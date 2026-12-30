import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@/test/render';
import { OfflineLibrary, SaveOfflineDialog } from '@/components/shelf/OfflineBooks';
import {
  cacheName,
  getDownloadCheckpoint,
  getOfflineBook,
  saveDownloadCheckpoint,
} from '@/lib/offline-books';
import type { BookManifest, RenderedSection } from '@/lib/types';

vi.mock('@/lib/toast', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
}));

interface StoredEntry {
  body: Uint8Array;
  status: number;
  headers: Record<string, string>;
}

function createMemoryCacheStorage() {
  const buckets = new Map<string, Map<string, StoredEntry>>();

  const toKey = (request: RequestInfo | URL) => {
    if (typeof request === 'string') return request;
    if (request instanceof URL) return request.pathname + request.search;
    return new URL(request.url, location.origin).pathname + new URL(request.url, location.origin).search;
  };

  const toResponse = (entry: StoredEntry) =>
    new Response(entry.body.slice(), { status: entry.status, headers: entry.headers });

  const makeCache = (name: string): Cache => ({
    async put(request: RequestInfo | URL, response: Response) {
      let bucket = buckets.get(name);
      if (!bucket) {
        bucket = new Map();
        buckets.set(name, bucket);
      }
      const buf = new Uint8Array(await response.arrayBuffer());
      const headers: Record<string, string> = {};
      response.headers.forEach((value, headerKey) => {
        headers[headerKey] = value;
      });
      bucket.set(toKey(request), { body: buf, status: response.status, headers });
    },
    async match(request: RequestInfo | URL) {
      const entry = buckets.get(name)?.get(toKey(request));
      return entry ? toResponse(entry) : undefined;
    },
    async delete(request: RequestInfo | URL) {
      return buckets.get(name)?.delete(toKey(request)) ?? false;
    },
    async keys() {
      return [...(buckets.get(name)?.keys() ?? [])].map(url => new Request(new URL(url, location.origin)));
    },
  } as unknown as Cache);

  const storage: CacheStorage = {
    async open(name: string) {
      if (!buckets.has(name)) buckets.set(name, new Map());
      return makeCache(name);
    },
    async delete(name: string) {
      return buckets.delete(name);
    },
    async has(name: string) {
      return buckets.has(name);
    },
    async keys() {
      return [...buckets.keys()];
    },
    async match(request: RequestInfo | URL, matchOptions?: MultiCacheQueryOptions) {
      const key = toKey(request);
      if (matchOptions?.cacheName) {
        const entry = buckets.get(matchOptions.cacheName)?.get(key);
        return entry ? toResponse(entry) : undefined;
      }
      for (const bucket of buckets.values()) {
        const entry = bucket.get(key);
        if (entry) return toResponse(entry);
      }
      return undefined;
    },
  };

  return {
    storage,
    hasCache: (name: string) => buckets.has(name),
  };
}

function createManifest(bookId: string, count: number, hash = 'hash-ui-1'): BookManifest {
  return {
    book_id: bookId,
    content_hash: hash,
    format: 'epub',
    mode: 'reflow',
    title: '白鹿原',
    author: '陈忠实',
    total_weight: count * 100,
    toc: [],
    sections: Array.from({ length: count }, (_, index) => ({
      index,
      id: `sec-${index}`,
      label: `第 ${index + 1} 章`,
      weight: 100,
      start_frac: index / count,
      end_frac: (index + 1) / count,
      linear: true,
    })),
  };
}

function createSection(bookId: string, index: number): RenderedSection {
  return {
    index,
    html: `<p>Chapter ${index + 1} of ${bookId}</p>`,
    css: '',
    block_count: 1,
    char_count: 20,
  };
}

function jsonResponse(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function requestPath(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.pathname + input.search;
  return new URL(input.url, location.origin).pathname + new URL(input.url, location.origin).search;
}

describe('OfflineBooks UI', () => {
  beforeEach(() => {
    localStorage.clear();
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        controller: {
          postMessage: vi.fn((message: unknown, transfer?: Transferable[]) => {
            if (message === 'prepare-offline-reader' && transfer?.[0] instanceof MessagePort) {
              transfer[0].postMessage(true);
              transfer[0].close();
            }
          }),
        },
      },
    });
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: {
        persist: vi.fn().mockResolvedValue(true),
        estimate: vi.fn().mockResolvedValue({ quota: 50 * 1024 * 1024, usage: 1024 }),
      },
    });
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: undefined,
    });
  });

  afterEach(() => {
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('pauses in SaveOfflineDialog, resumes via "继续下载" with 0 duplicate requests for cached chapters, and publishes copy', async () => {
    const bookId = 'ui-resume-book';
    const manifest = createManifest(bookId, 4, 'hash-ui-v1');
    const mem = createMemoryCacheStorage();
    vi.stubGlobal('caches', mem.storage);

    const requestedSections: number[] = [];
    let holdAfterTwo = true;
    const releaseHold = Promise.withResolvers<void>();

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = requestPath(input);
      if (url === `/api/books/${bookId}/manifest`) return jsonResponse(manifest);
      if (url === `/api/progress/${bookId}`) {
        return jsonResponse({ book_id: bookId, user_id: 'u', cfi: 'zr:v1:sec=0', percentage: 10, updated_at: '2026-01-01T00:00:00Z' });
      }
      const secMatch = url.match(new RegExp(`^/api/books/${bookId}/sections/(\\d+)$`));
      if (secMatch) {
        const idx = Number(secMatch[1]);
        requestedSections.push(idx);
        if (holdAfterTwo && idx >= 2) {
          await new Promise<void>((resolve, reject) => {
            if (init?.signal?.aborted) reject(init.signal.reason);
            else {
              init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
              void releaseHold.promise.then(resolve);
            }
          });
        }
        return jsonResponse(createSection(bookId, idx));
      }
      throw new Error(`Unexpected request: ${url}`);
    }));

    const onClose = vi.fn();
    render(<SaveOfflineDialog bookId={bookId} onClose={onClose} />);

    // Wait for manifest load and start saving
    const saveBtn = await screen.findByRole('button', { name: '保存整本' });
    fireEvent.click(saveBtn);

    // Wait until 2 chapters are saved while chapters 2 & 3 are paused on hold
    await waitFor(() => {
      expect(screen.getByText(/已保存 2 \/ 4 章/)).toBeInTheDocument();
    });

    // Click "暂停" -> keeps checkpoint & stays in dialog showing "继续下载" and "放弃已缓存进度"
    fireEvent.click(screen.getByRole('button', { name: '暂停' }));

    const resumeBtn = await screen.findByRole('button', { name: '继续下载' });
    expect(screen.getByText(/已暂停：已保存 2 \/ 4 章/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '放弃已缓存进度' })).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();

    const cp = getDownloadCheckpoint(bookId);
    expect(cp?.status).toBe('paused');
    expect(cp?.completedIndexes).toEqual([0, 1]);
    expect(mem.hasCache(cacheName(cp!.token))).toBe(true);

    // Click "继续下载" -> must request ONLY chapters [2, 3], 0 duplicate requests for [0, 1]
    holdAfterTwo = false;
    releaseHold.resolve();
    requestedSections.length = 0;

    fireEvent.click(resumeBtn);

    await waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    expect(requestedSections.sort()).toEqual([2, 3]);
    expect(getOfflineBook(bookId)?.token).toBe(cp!.token);
    expect(getDownloadCheckpoint(bookId)).toBeUndefined();
  });

  it('discards cached progress completely when clicking "放弃已缓存进度" in SaveOfflineDialog', async () => {
    const bookId = 'ui-discard-book';
    const manifest = createManifest(bookId, 5, 'hash-discard');
    const mem = createMemoryCacheStorage();
    vi.stubGlobal('caches', mem.storage);

    const cpToken = crypto.randomUUID();
    await mem.storage.open(cacheName(cpToken));
    saveDownloadCheckpoint({
      id: bookId,
      token: cpToken,
      title: manifest.title,
      author: manifest.author,
      format: 'epub',
      hash: manifest.content_hash,
      paged: false,
      first: 0,
      last: 4,
      count: 5,
      completedIndexes: [0, 1, 2],
      savedMedia: [],
      bytes: 4096,
      status: 'failed',
      updatedAt: Date.now(),
      error: '下载中断，请检查网络和浏览器存储权限后重试',
    });

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (requestPath(input) === `/api/books/${bookId}/manifest`) return jsonResponse(manifest);
      throw new Error(`Unexpected: ${requestPath(input)}`);
    }));

    render(<SaveOfflineDialog bookId={bookId} onClose={vi.fn()} />);

    expect(await screen.findByRole('button', { name: '继续下载' })).toBeInTheDocument();
    expect(screen.getByText(/上次下载中断：已保存 3 \/ 5 章/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '放弃已缓存进度' }));

    await waitFor(() => {
      expect(getDownloadCheckpoint(bookId)).toBeUndefined();
      expect(mem.hasCache(cacheName(cpToken))).toBe(false);
    });
    expect(await screen.findByRole('button', { name: '保存整本' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '放弃已缓存进度' })).not.toBeInTheDocument();
  });

  it('shows incomplete resumable tasks in OfflineLibrary, syncs via OFFLINE_BOOKS_CHANGED, opens resume online and supports cleanup', async () => {
    const bookId = 'ui-lib-book';
    const mem = createMemoryCacheStorage();
    vi.stubGlobal('caches', mem.storage);

    const onRead = vi.fn();
    const onUpdate = vi.fn();
    const onClose = vi.fn();

    render(<OfflineLibrary onRead={onRead} onUpdate={onUpdate} onClose={onClose} />);
    expect(screen.getByText(/还没有离线副本/)).toBeInTheDocument();

    // Creating a checkpoint dispatches OFFLINE_BOOKS_CHANGED -> OfflineLibrary updates immediately
    const cpToken = crypto.randomUUID();
    await mem.storage.open(cacheName(cpToken));
    saveDownloadCheckpoint({
      id: bookId,
      token: cpToken,
      title: '红楼梦',
      author: '曹雪芹',
      format: 'epub',
      hash: 'hash-hlm',
      paged: false,
      first: 0,
      last: 5,
      count: 6,
      completedIndexes: [0, 1, 2],
      savedMedia: [],
      bytes: 128 * 1024,
      status: 'paused',
      updatedAt: Date.now(),
    });

    expect(await screen.findByText('红楼梦')).toBeInTheDocument();
    expect(screen.getByText(/已暂停 · 已保存 3 \/ 6 章/)).toBeInTheDocument();

    // Clicking "继续下载" opens SaveOfflineDialog via onUpdate(bookId)
    fireEvent.click(screen.getByRole('button', { name: '继续下载' }));
    expect(onUpdate).toHaveBeenCalledExactlyOnceWith(bookId);

    // Clicking "清理" removes checkpoint and discards staging cache
    fireEvent.click(screen.getByRole('button', { name: '清理' }));
    await waitFor(() => {
      expect(getDownloadCheckpoint(bookId)).toBeUndefined();
      expect(mem.hasCache(cacheName(cpToken))).toBe(false);
    });
    expect(screen.queryByText('红楼梦')).not.toBeInTheDocument();
  });

  it('cancels active download and cleans staging cache when clicking "取消下载", and warns on outdated checkpoints', async () => {
    const bookId = 'ui-cancel-book';
    const manifestV2 = createManifest(bookId, 4, 'hash-ui-v2');
    const mem = createMemoryCacheStorage();
    vi.stubGlobal('caches', mem.storage);

    // Seed an outdated checkpoint (hash-ui-v1 vs manifestV2 hash-ui-v2)
    const staleToken = crypto.randomUUID();
    await mem.storage.open(cacheName(staleToken));
    saveDownloadCheckpoint({
      id: bookId,
      token: staleToken,
      title: manifestV2.title,
      author: manifestV2.author,
      format: 'epub',
      hash: 'hash-ui-v1',
      paged: false,
      first: 0,
      last: 3,
      count: 4,
      completedIndexes: [0, 1],
      savedMedia: [],
      bytes: 1024,
      status: 'paused',
      updatedAt: Date.now(),
    });

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = requestPath(input);
      if (url === `/api/books/${bookId}/manifest`) return jsonResponse(manifestV2);
      const secMatch = url.match(new RegExp(`^/api/books/${bookId}/sections/(\\d+)$`));
      if (secMatch) {
        const idx = Number(secMatch[1]);
        if (idx >= 2) {
          await new Promise<void>((_, reject) => {
            if (init?.signal?.aborted) reject(init.signal.reason);
            else init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
          });
        }
        return jsonResponse(createSection(bookId, idx));
      }
      throw new Error(`Unexpected: ${url}`);
    }));

    const onClose = vi.fn();
    render(<SaveOfflineDialog bookId={bookId} onClose={onClose} />);

    // Outdated checkpoint warns the user and shows "保存整本" instead of "继续下载"
    expect(await screen.findByText(/原书已更新，旧的未完成缓存已失效/)).toBeInTheDocument();
    const saveBtn = screen.getByRole('button', { name: '保存整本' });
    fireEvent.click(saveBtn);

    await waitFor(() => {
      expect(screen.getByText(/已保存 2 \/ 4 章/)).toBeInTheDocument();
    });
    const activeToken = getDownloadCheckpoint(bookId)?.token;
    expect(activeToken).toBeDefined();
    expect(activeToken).not.toBe(staleToken);
    expect(mem.hasCache(cacheName(staleToken))).toBe(false);

    // Explicit "取消下载" wipes the active staging cache & checkpoint and closes the dialog
    fireEvent.click(screen.getByRole('button', { name: '取消下载' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(getDownloadCheckpoint(bookId)).toBeUndefined();
      expect(mem.hasCache(cacheName(activeToken!))).toBe(false);
    });
  });

  it('shows storage error instead of misleading paused state when checkpoint write hits QuotaExceededError, and recovers after freeing space', async () => {
    const bookId = 'ui-cp-quota-pause';
    const manifest = createManifest(bookId, 4, 'hash-ui-quota');
    const mem = createMemoryCacheStorage();
    vi.stubGlobal('caches', mem.storage);

    let blockCheckpointWrites = true;
    const nativeSetItem = localStorage.setItem.bind(localStorage);
    vi.spyOn(localStorage, 'setItem').mockImplementation((key: string, value: string) => {
      if (blockCheckpointWrites && key.includes('z-reader-download-checkpoint:')) {
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      }
      return nativeSetItem(key, value);
    });

    let holdAfterTwo = true;
    const releaseHold = Promise.withResolvers<void>();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = requestPath(input);
      if (url === `/api/books/${bookId}/manifest`) return jsonResponse(manifest);
      if (url === `/api/progress/${bookId}`) {
        return jsonResponse({ book_id: bookId, user_id: 'u', cfi: '', percentage: 0, updated_at: '' });
      }
      const secMatch = url.match(new RegExp(`^/api/books/${bookId}/sections/(\\d+)$`));
      if (secMatch) {
        const idx = Number(secMatch[1]);
        if (holdAfterTwo && idx >= 2) {
          await new Promise<void>((resolve, reject) => {
            if (init?.signal?.aborted) reject(init.signal.reason);
            else {
              init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
              void releaseHold.promise.then(resolve);
            }
          });
        }
        return jsonResponse(createSection(bookId, idx));
      }
      throw new Error(`Unexpected: ${url}`);
    }));

    const onClose = vi.fn();
    render(<SaveOfflineDialog bookId={bookId} onClose={onClose} />);

    fireEvent.click(await screen.findByRole('button', { name: '保存整本' }));
    await waitFor(() => {
      expect(screen.getByText(/已保存 2 \/ 4 章/)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: '暂停' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/存储空间不足|无法保存暂停进度/);
    expect(screen.queryByText(/已暂停/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '继续下载' })).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(await mem.storage.keys()).toEqual([]);

    // User frees space and retries cleanly
    blockCheckpointWrites = false;
    holdAfterTwo = false;
    releaseHold.resolve();

    fireEvent.click(screen.getByRole('button', { name: '保存整本' }));
    await waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });
    expect(getOfflineBook(bookId)?.id).toBe(bookId);
  });

  it('replaces misleading "已暂停" label with an alert when updating an existing paused checkpoint hits QuotaExceededError', async () => {
    const bookId = 'ui-cp-update-quota';
    const manifest = createManifest(bookId, 4, 'hash-ui-update');
    const mem = createMemoryCacheStorage();
    vi.stubGlobal('caches', mem.storage);

    const cpToken = crypto.randomUUID();
    const cache = await mem.storage.open(cacheName(cpToken));
    await cache.put(`/_zr_read/${cpToken}/manifest`, jsonResponse(manifest));
    await cache.put(`/_zr_read/${cpToken}/sections/0`, jsonResponse(createSection(bookId, 0)));
    saveDownloadCheckpoint({
      id: bookId,
      token: cpToken,
      title: manifest.title,
      author: manifest.author,
      format: 'epub',
      hash: manifest.content_hash,
      paged: false,
      first: 0,
      last: 3,
      count: 4,
      completedIndexes: [0],
      savedMedia: [],
      bytes: 512,
      status: 'paused',
      updatedAt: Date.now(),
    });

    const nativeSetItem = localStorage.setItem.bind(localStorage);
    vi.spyOn(localStorage, 'setItem').mockImplementation((key: string, value: string) => {
      if (key.includes('z-reader-download-checkpoint:')) {
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      }
      return nativeSetItem(key, value);
    });

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = requestPath(input);
      if (url === `/api/books/${bookId}/manifest`) return jsonResponse(manifest);
      const secMatch = url.match(new RegExp(`^/api/books/${bookId}/sections/(\\d+)$`));
      if (secMatch) {
        const idx = Number(secMatch[1]);
        if (idx >= 2) {
          await new Promise<void>((_, reject) => {
            if (init?.signal?.aborted) reject(init.signal.reason);
            else init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
          });
        }
        return jsonResponse(createSection(bookId, idx));
      }
      throw new Error(`Unexpected: ${url}`);
    }));

    render(<SaveOfflineDialog bookId={bookId} onClose={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: '继续下载' }));

    await waitFor(() => {
      expect(screen.getByText(/已保存 2 \/ 4 章/)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: '暂停' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('无法更新暂停进度');
    expect(screen.queryByText(/已暂停：/)).not.toBeInTheDocument();
    expect(screen.getByText(/断点未能更新：已保留上次保存的 1 \/ 4 章/)).toBeInTheDocument();
    expect(mem.hasCache(cacheName(cpToken))).toBe(true);
  });
});
