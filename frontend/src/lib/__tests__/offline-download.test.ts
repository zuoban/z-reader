import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '@/lib/api';
import { setAccessGeneration } from '@/lib/library-access';
import {
  cacheName,
  clearOfflineBooks,
  copyPath,
  getDownloadCheckpoint,
  getOfflineBook,
  publishCopy,
  readOfflinePart,
} from '@/lib/offline-books';
import {
  CheckpointPersistError,
  discardDownloadCheckpoint,
  downloadBook,
  DownloadCancelledError,
  DownloadPausedError,
  isCheckpointPersistError,
  isDownloadCancelledError,
  isDownloadPausedError,
  isQuotaExceededError,
} from '@/lib/offline-download';
import type { BookManifest, RenderedSection } from '@/lib/types';

interface StoredEntry {
  body: Uint8Array;
  status: number;
  headers: Record<string, string>;
}

function createMemoryCacheStorage(options?: {
  onPut?: (name: string, key: string) => void;
  onMatch?: (name: string, key: string) => void;
  onKeys?: (name: string) => void;
}) {
  const buckets = new Map<string, Map<string, StoredEntry>>();

  const toKey = (request: RequestInfo | URL) => {
    if (typeof request === 'string') return request;
    if (request instanceof URL) return request.pathname + request.search;
    return new URL(request.url, location.origin).pathname + new URL(request.url, location.origin).search;
  };

  const toResponse = (entry: StoredEntry) =>
    new Response(entry.body.slice(), { status: entry.status, headers: entry.headers });

  const makeCache = (name: string): Cache => {
    const getBucket = () => {
      let bucket = buckets.get(name);
      if (!bucket) {
        bucket = new Map();
        buckets.set(name, bucket);
      }
      return bucket;
    };
    return {
      async put(request: RequestInfo | URL, response: Response) {
        const key = toKey(request);
        options?.onPut?.(name, key);
        const buf = new Uint8Array(await response.arrayBuffer());
        const headers: Record<string, string> = {};
        response.headers.forEach((value, headerKey) => {
          headers[headerKey] = value;
        });
        getBucket().set(key, { body: buf, status: response.status, headers });
      },
      async match(request: RequestInfo | URL) {
        const key = toKey(request);
        options?.onMatch?.(name, key);
        const entry = buckets.get(name)?.get(key);
        return entry ? toResponse(entry) : undefined;
      },
      async delete(request: RequestInfo | URL) {
        return buckets.get(name)?.delete(toKey(request)) ?? false;
      },
      async keys() {
        options?.onKeys?.(name);
        return [...(buckets.get(name)?.keys() ?? [])].map(url => new Request(new URL(url, location.origin)));
      },
    } as unknown as Cache;
  };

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
    buckets,
    hasCache: (name: string) => buckets.has(name),
    deleteEntry: (name: string, path: string) => buckets.get(name)?.delete(path) ?? false,
    hasEntry: (name: string, path: string) => buckets.get(name)?.has(path) ?? false,
  };
}

function createManifest(
  bookId: string,
  sectionCount: number,
  hash = 'hash-v1',
  mode: 'reflow' | 'paged' = 'reflow',
): BookManifest {
  return {
    book_id: bookId,
    content_hash: hash,
    format: mode === 'paged' ? 'pdf' : 'epub',
    mode,
    title: `测试书籍 ${bookId}`,
    author: '测试作者',
    total_weight: sectionCount * 100,
    toc: [],
    sections: Array.from({ length: sectionCount }, (_, index) => ({
      index,
      id: `sec-${index}`,
      label: `第 ${index + 1} 章`,
      weight: 100,
      start_frac: index / sectionCount,
      end_frac: (index + 1) / sectionCount,
      linear: true,
    })),
  };
}

function createSection(bookId: string, index: number, mediaFiles: string[]): RenderedSection {
  const base = `/api/books/${encodeURIComponent(bookId)}/resources/`;
  const imgs = mediaFiles.map(file => `<img src="${base}${file}">`).join('');
  return {
    index,
    html: `<section><h1>Chapter ${index + 1}</h1>${imgs}</section>`,
    css: '',
    block_count: 2,
    char_count: 40,
  };
}

function jsonResponse(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function imageResponse(label: string) {
  return new Response(new Uint8Array(Array.from(label).map(ch => ch.charCodeAt(0))), {
    status: 200,
    headers: { 'Content-Type': 'image/png' },
  });
}

function installServiceWorkerMock() {
  const postMessage = vi.fn((message: unknown, transfer?: Transferable[]) => {
    if (message === 'prepare-offline-reader' && transfer?.[0] instanceof MessagePort) {
      const port = transfer[0];
      port.postMessage(true);
      port.close();
    }
  });
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: { controller: { postMessage } },
  });
  return postMessage;
}

function installLockMock(options?: { busy?: boolean }) {
  const activeLocks = new Set<string>();
  const request = vi.fn(
    async <T,>(
      name: string,
      lockOptions: { ifAvailable?: boolean },
      callback: (lock: { name: string } | null) => Promise<T>,
    ): Promise<T> => {
      if (options?.busy || (lockOptions.ifAvailable && activeLocks.has(name))) {
        return callback(null);
      }
      activeLocks.add(name);
      try {
        return await callback({ name });
      } finally {
        activeLocks.delete(name);
      }
    },
  );
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: { request },
  });
  return { request, activeLocks };
}

function installStorageMock(estimateResult: StorageEstimate = { quota: 100 * 1024 * 1024, usage: 1024 }) {
  const estimate = vi.fn().mockResolvedValue(estimateResult);
  const persist = vi.fn().mockResolvedValue(true);
  Object.defineProperty(navigator, 'storage', {
    configurable: true,
    value: { estimate, persist },
  });
  return { estimate, persist };
}

function requestPath(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.pathname + input.search;
  return new URL(input.url, location.origin).pathname + new URL(input.url, location.origin).search;
}

describe('offline-download resumable engine', () => {
  beforeEach(() => {
    localStorage.clear();
    installServiceWorkerMock();
    installLockMock();
    installStorageMock();
  });

  afterEach(() => {
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('quantifies retry HTTP requests: resumes 6-chapter book after chapter 4 failure with 0 duplicate requests for cached chapters and shared media', async () => {
    const bookId = 'book-quantified';
    const manifest = createManifest(bookId, 6, 'hash-v2');
    const mem = createMemoryCacheStorage();
    vi.stubGlobal('caches', mem.storage);

    // Seed an existing published offline copy that must stay intact while downloading the update
    const oldToken = crypto.randomUUID();
    const oldCache = await mem.storage.open(cacheName(oldToken));
    await oldCache.put(copyPath(oldToken, 'manifest'), jsonResponse(createManifest(bookId, 6, 'hash-v1')));
    publishCopy({
      id: bookId,
      token: oldToken,
      title: '旧版本',
      author: '测试作者',
      format: 'epub',
      hash: 'hash-v1',
      paged: false,
      first: 0,
      last: 5,
      count: 6,
      bytes: 512,
      savedAt: 1,
    });

    let failChapter3 = true;
    const attempt1SectionRequests: number[] = [];
    const attempt1MediaRequests: string[] = [];
    const attempt2SectionRequests: number[] = [];
    const attempt2MediaRequests: string[] = [];
    let currentAttempt: 1 | 2 = 1;

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = requestPath(input);
      if (url === `/api/books/${bookId}/manifest`) {
        return jsonResponse(manifest);
      }
      if (url === `/api/progress/${bookId}`) {
        return jsonResponse({ book_id: bookId, user_id: 'u', cfi: 'zr:v1:sec=2', percentage: 40, updated_at: '2026-01-01T00:00:00Z' });
      }
      const secMatch = url.match(new RegExp(`^/api/books/${bookId}/sections/(\\d+)$`));
      if (secMatch) {
        const idx = Number(secMatch[1]);
        if (currentAttempt === 1) attempt1SectionRequests.push(idx);
        else attempt2SectionRequests.push(idx);
        if (failChapter3 && idx >= 3) {
          throw new TypeError('Failed to fetch');
        }
        // Let chapter 0 finish slightly ahead of chapters 1 and 2 so worker 0 probes chapter 3
        // and trips hasWorkerError before workers 1 and 2 pick up chapters 4 and 5.
        if (currentAttempt === 1 && (idx === 1 || idx === 2)) {
          await new Promise(resolve => setTimeout(resolve, 15));
        }
        return jsonResponse(createSection(bookId, idx, ['shared.png', `ch${idx}.png`]));
      }
      const resMatch = url.match(new RegExp(`^/api/books/${bookId}/resources/(.+)$`));
      if (resMatch) {
        const name = resMatch[1];
        if (currentAttempt === 1) attempt1MediaRequests.push(name);
        else attempt2MediaRequests.push(name);
        return imageResponse(`img-${name}`);
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    // Attempt 1: chapters 0, 1, 2 succeed; chapter 3 fails with network error
    const progress1: number[] = [];
    await expect(downloadBook({
      manifest,
      first: 0,
      last: 5,
      signal: new AbortController().signal,
      onProgress: done => progress1.push(done),
    })).rejects.toThrow(TypeError);

    // Existing published copy must be completely untouched
    expect(getOfflineBook(bookId)?.token).toBe(oldToken);
    expect(mem.hasCache(cacheName(oldToken))).toBe(true);

    // Checkpoint preserves the 3 completed chapters + shared/chapter images
    const cp = getDownloadCheckpoint(bookId);
    expect(cp).toBeDefined();
    expect(cp?.status).toBe('failed');
    expect(cp?.completedIndexes).toEqual([0, 1, 2]);
    expect(cp?.savedMedia).toEqual([
      `media/api/books/${bookId}/resources/ch0.png`,
      `media/api/books/${bookId}/resources/ch1.png`,
      `media/api/books/${bookId}/resources/ch2.png`,
      `media/api/books/${bookId}/resources/shared.png`,
    ]);
    expect(mem.hasCache(cacheName(cp!.token))).toBe(true);

    // Attempt 2: network recovers -> resume from checkpoint
    failChapter3 = false;
    currentAttempt = 2;
    const progress2: number[] = [];
    const published = await downloadBook({
      manifest,
      first: 0,
      last: 5,
      resume: true,
      signal: new AbortController().signal,
      onProgress: done => progress2.push(done),
    });

    // Quantified HTTP request assertions:
    // Attempt 1 completed 0, 1, 2 and attempted 3 (which failed), never fetched 4 or 5
    expect(attempt1SectionRequests.filter(idx => idx < 3).sort()).toEqual([0, 1, 2]);
    expect(attempt1SectionRequests).not.toContain(4);
    expect(attempt1SectionRequests).not.toContain(5);
    // Attempt 2 requested ONLY remaining chapters [3, 4, 5]: 0 duplicate requests for [0, 1, 2]!
    expect(attempt2SectionRequests.sort()).toEqual([3, 4, 5]);
    const totalSuccessfulSectionRequests =
      attempt1SectionRequests.filter(idx => idx !== 3).length + attempt2SectionRequests.length;
    expect(totalSuccessfulSectionRequests).toBe(6);

    // Shared image requested ONLY ONCE across all 6 chapters & both attempts; cached ch0..ch2 images 0 duplicate requests
    expect(attempt1MediaRequests.filter(name => name === 'shared.png')).toHaveLength(1);
    expect(attempt2MediaRequests).not.toContain('shared.png');
    expect(attempt2MediaRequests).not.toContain('ch0.png');
    expect(attempt2MediaRequests).not.toContain('ch1.png');
    expect(attempt2MediaRequests).not.toContain('ch2.png');
    expect(attempt2MediaRequests.sort()).toEqual(['ch3.png', 'ch4.png', 'ch5.png']);

    // Progress resumed from 3 -> 4 -> 5 -> 6
    expect(progress2[0]).toBe(3);
    expect(progress2[progress2.length - 1]).toBe(6);

    // Atomic publish replaced old copy, reused checkpoint token, cleared checkpoint, discarded old copy
    expect(published.token).toBe(cp!.token);
    expect(published.hash).toBe('hash-v2');
    expect(getOfflineBook(bookId)?.token).toBe(cp!.token);
    expect(getDownloadCheckpoint(bookId)).toBeUndefined();
    expect(mem.hasCache(cacheName(oldToken))).toBe(false);
    const verifiedSec0 = await readOfflinePart<RenderedSection>(published, 'sections/0');
    const verifiedSec5 = await readOfflinePart<RenderedSection>(published, 'sections/5');
    expect(verifiedSec0.index).toBe(0);
    expect(verifiedSec5.index).toBe(5);
  });

  it('distinguishes pause (keeps staging cache, checkpoint, releases lock, resumes with 0 duplicates) vs cancel (wipes staging cache & checkpoint)', async () => {
    const bookId = 'book-pause-cancel';
    const manifest = createManifest(bookId, 4, 'hash-pc');
    const mem = createMemoryCacheStorage();
    vi.stubGlobal('caches', mem.storage);
    const locks = installLockMock();

    const sectionRequests: number[] = [];
    const gateCh2 = Promise.withResolvers<void>();
    let gateEnabled = true;

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = requestPath(input);
      if (url === `/api/books/${bookId}/manifest`) return jsonResponse(manifest);
      if (url === `/api/progress/${bookId}`) return jsonResponse({ book_id: bookId, user_id: 'u', cfi: '', percentage: 0, updated_at: '' });
      const secMatch = url.match(new RegExp(`^/api/books/${bookId}/sections/(\\d+)$`));
      if (secMatch) {
        const idx = Number(secMatch[1]);
        sectionRequests.push(idx);
        if (gateEnabled && idx >= 2) {
          await new Promise<void>((resolve, reject) => {
            if (init?.signal?.aborted) {
              reject(init.signal.reason);
              return;
            }
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
            void gateCh2.promise.then(resolve);
          });
        }
        return jsonResponse(createSection(bookId, idx, ['shared.png']));
      }
      if (url === `/api/books/${bookId}/resources/shared.png`) {
        return imageResponse('shared');
      }
      throw new Error(`Unexpected request: ${url}`);
    }));

    const pauseController = new AbortController();
    let pausedError: unknown;
    try {
      await downloadBook({
        manifest,
        first: 0,
        last: 3,
        signal: new AbortController().signal,
        pauseSignal: pauseController.signal,
        onProgress: done => {
          if (done >= 2 && !pauseController.signal.aborted) {
            pauseController.abort();
          }
        },
      });
    } catch (error) {
      pausedError = error;
    }

    expect(isDownloadPausedError(pausedError)).toBe(true);
    expect(pausedError).toBeInstanceOf(DownloadPausedError);
    // Lock must be released on pause
    expect(locks.activeLocks.size).toBe(0);

    const cp = getDownloadCheckpoint(bookId);
    expect(cp?.status).toBe('paused');
    expect(cp?.completedIndexes).toEqual([0, 1]);
    expect(mem.hasCache(cacheName(cp!.token))).toBe(true);

    // Resume to completion with 0 duplicate requests for chapters 0 & 1
    gateEnabled = false;
    gateCh2.resolve();
    sectionRequests.length = 0;

    const book = await downloadBook({
      manifest,
      first: 0,
      last: 3,
      resume: true,
      signal: new AbortController().signal,
      onProgress: () => {},
    });
    expect(sectionRequests.sort()).toEqual([2, 3]);
    expect(book.token).toBe(cp!.token);
    expect(getDownloadCheckpoint(bookId)).toBeUndefined();
    expect(locks.activeLocks.size).toBe(0);

    // Now start a second download (update) and explicitly CANCEL -> must wipe staging cache & checkpoint, keeping published copy
    const manifestV2 = createManifest(bookId, 4, 'hash-pc-v2');
    const cancelGate = Promise.withResolvers<void>();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = requestPath(input);
      if (url === `/api/books/${bookId}/manifest`) return jsonResponse(manifestV2);
      const secMatch = url.match(new RegExp(`^/api/books/${bookId}/sections/(\\d+)$`));
      if (secMatch) {
        const idx = Number(secMatch[1]);
        if (idx >= 2) {
          await new Promise<void>((resolve, reject) => {
            if (init?.signal?.aborted) {
              reject(init.signal.reason);
              return;
            }
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
            void cancelGate.promise.then(resolve);
          });
        }
        return jsonResponse(createSection(bookId, idx, []));
      }
      throw new Error(`Unexpected request: ${url}`);
    }));

    const cancelController = new AbortController();
    let stagedTokenDuringRun = '';
    let cancelErr: unknown;
    try {
      await downloadBook({
        manifest: manifestV2,
        first: 0,
        last: 3,
        signal: cancelController.signal,
        onProgress: done => {
          stagedTokenDuringRun = getDownloadCheckpoint(bookId)?.token ?? stagedTokenDuringRun;
          if (done >= 1 && !cancelController.signal.aborted) {
            cancelController.abort(new DownloadCancelledError());
          }
        },
      });
    } catch (error) {
      cancelErr = error;
    }

    expect(isDownloadCancelledError(cancelErr)).toBe(true);
    expect(stagedTokenDuringRun).not.toBe('');
    expect(getDownloadCheckpoint(bookId)).toBeUndefined();
    expect(mem.hasCache(cacheName(stagedTokenDuringRun))).toBe(false);
    // Previously published v1 copy remains untouched!
    expect(getOfflineBook(bookId)?.token).toBe(book.token);
    expect(mem.hasCache(cacheName(book.token))).toBe(true);
    expect(locks.activeLocks.size).toBe(0);
  });

  it('destroys stale staging cache and starts fresh when content_hash changes, and wipes everything on accessGeneration rotation / 401', async () => {
    const bookId = 'book-drift-auth';
    const manifestV1 = createManifest(bookId, 3, 'hash-v1');
    const manifestV2 = createManifest(bookId, 3, 'hash-v2');
    const mem = createMemoryCacheStorage();
    vi.stubGlobal('caches', mem.storage);

    const requested: Array<{ hash: string; idx: number }> = [];
    let activeManifest = manifestV1;
    let pauseAfterFirst = true;

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = requestPath(input);
      if (url === `/api/books/${bookId}/manifest`) return jsonResponse(activeManifest);
      if (url === `/api/progress/${bookId}`) return jsonResponse({ book_id: bookId, user_id: 'u', cfi: '', percentage: 0, updated_at: '' });
      const secMatch = url.match(new RegExp(`^/api/books/${bookId}/sections/(\\d+)$`));
      if (secMatch) {
        const idx = Number(secMatch[1]);
        requested.push({ hash: activeManifest.content_hash!, idx });
        if (pauseAfterFirst && idx >= 1) {
          await new Promise<void>((_, reject) => {
            if (init?.signal?.aborted) reject(init.signal.reason);
            else init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
          });
        }
        return jsonResponse(createSection(bookId, idx, []));
      }
      throw new Error(`Unexpected: ${url}`);
    }));

    // Pause during v1 after chapter 0
    const pauseCtrl = new AbortController();
    await expect(downloadBook({
      manifest: manifestV1,
      first: 0,
      last: 2,
      signal: new AbortController().signal,
      pauseSignal: pauseCtrl.signal,
      onProgress: done => {
        if (done >= 1) pauseCtrl.abort();
      },
    })).rejects.toSatisfy(isDownloadPausedError);

    const staleCp = getDownloadCheckpoint(bookId)!;
    expect(staleCp.hash).toBe('hash-v1');
    expect(mem.hasCache(cacheName(staleCp.token))).toBe(true);

    // Book updates to v2 -> resuming with manifestV2 discards old staging cache and downloads all 3 chapters fresh
    activeManifest = manifestV2;
    pauseAfterFirst = false;
    requested.length = 0;

    const bookV2 = await downloadBook({
      manifest: manifestV2,
      first: 0,
      last: 2,
      resume: true,
      signal: new AbortController().signal,
      onProgress: () => {},
    });
    expect(bookV2.token).not.toBe(staleCp.token);
    expect(mem.hasCache(cacheName(staleCp.token))).toBe(false);
    expect(requested.map(r => r.idx).sort()).toEqual([0, 1, 2]);

    // Case B: accessGeneration rotates mid-download -> wipes staging cache and checkpoint immediately
    const authBookId = 'book-auth-rotate';
    const authManifest = createManifest(authBookId, 3, 'hash-auth');
    setAccessGeneration('gen-initial');

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = requestPath(input);
      if (url === `/api/books/${authBookId}/manifest`) return jsonResponse(authManifest);
      const secMatch = url.match(new RegExp(`^/api/books/${authBookId}/sections/(\\d+)$`));
      if (secMatch) {
        const idx = Number(secMatch[1]);
        if (idx >= 1) {
          await new Promise<void>((_, reject) => {
            if (init?.signal?.aborted) reject(init.signal.reason);
            else init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
          });
        }
        return jsonResponse(createSection(authBookId, idx, []));
      }
      throw new Error(`Unexpected: ${url}`);
    }));

    let inFlightToken = '';
    await expect(downloadBook({
      manifest: authManifest,
      first: 0,
      last: 2,
      signal: new AbortController().signal,
      onProgress: done => {
        inFlightToken = getDownloadCheckpoint(authBookId)?.token ?? inFlightToken;
        if (done >= 1) {
          clearOfflineBooks();
          setAccessGeneration('gen-rotated');
        }
      },
    })).rejects.toThrow();

    expect(inFlightToken).not.toBe('');
    expect(mem.hasCache(cacheName(inFlightToken))).toBe(false);
    expect(getDownloadCheckpoint(authBookId)).toBeUndefined();
    // Switching back to old generation confirms old checkpoint was also wiped
    setAccessGeneration('gen-initial');
    expect(getDownloadCheckpoint(authBookId)).toBeUndefined();

    // Case C: 401 response during paused checkpoint resume wipes staging cache and checkpoint
    const book401 = 'book-401';
    const manifest401 = createManifest(book401, 2, 'hash-401');
    let return401 = false;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = requestPath(input);
      const secMatch = url.match(new RegExp(`^/api/books/${book401}/sections/(\\d+)$`));
      if (secMatch) {
        const idx = Number(secMatch[1]);
        if (return401) {
          return jsonResponse({ error: '访问已过期，请重新输入密码' }, 401);
        }
        if (idx === 1) {
          await new Promise<void>((_, reject) => {
            if (init?.signal?.aborted) reject(init.signal.reason);
            else init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
          });
        }
        return jsonResponse(createSection(book401, idx, []));
      }
      throw new Error(`Unexpected: ${url}`);
    }));

    const pause401 = new AbortController();
    await expect(downloadBook({
      manifest: manifest401,
      first: 0,
      last: 1,
      signal: new AbortController().signal,
      pauseSignal: pause401.signal,
      onProgress: done => {
        if (done >= 1) pause401.abort();
      },
    })).rejects.toSatisfy(isDownloadPausedError);

    const cp401 = getDownloadCheckpoint(book401)!;
    expect(mem.hasCache(cacheName(cp401.token))).toBe(true);

    return401 = true;
    await expect(downloadBook({
      manifest: manifest401,
      first: 0,
      last: 1,
      resume: true,
      signal: new AbortController().signal,
      onProgress: () => {},
    })).rejects.toThrow();

    expect(getDownloadCheckpoint(book401)).toBeUndefined();
    expect(mem.hasCache(cacheName(cp401.token))).toBe(false);
  });

  it('self-heals evicted staging cache entries on resume by re-downloading only missing sections/media', async () => {
    const bookId = 'book-self-heal';
    const manifest = createManifest(bookId, 6, 'hash-heal');
    const mem = createMemoryCacheStorage();
    vi.stubGlobal('caches', mem.storage);

    const fetchedSections: number[] = [];
    const fetchedMedia: string[] = [];
    let holdLast = true;

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = requestPath(input);
      if (url === `/api/books/${bookId}/manifest`) return jsonResponse(manifest);
      if (url === `/api/progress/${bookId}`) return jsonResponse({ book_id: bookId, user_id: 'u', cfi: '', percentage: 0, updated_at: '' });
      const secMatch = url.match(new RegExp(`^/api/books/${bookId}/sections/(\\d+)$`));
      if (secMatch) {
        const idx = Number(secMatch[1]);
        fetchedSections.push(idx);
        if (holdLast && idx === 5) {
          await new Promise<void>((_, reject) => {
            if (init?.signal?.aborted) reject(init.signal.reason);
            else init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
          });
        }
        return jsonResponse(createSection(bookId, idx, [`img${idx}.png`]));
      }
      const resMatch = url.match(new RegExp(`^/api/books/${bookId}/resources/(.+)$`));
      if (resMatch) {
        fetchedMedia.push(resMatch[1]);
        return imageResponse(`media-${resMatch[1]}`);
      }
      throw new Error(`Unexpected: ${url}`);
    }));

    // Download chapters 0..4, pause before chapter 5 completes
    const pauseCtrl = new AbortController();
    await expect(downloadBook({
      manifest,
      first: 0,
      last: 5,
      signal: new AbortController().signal,
      pauseSignal: pauseCtrl.signal,
      onProgress: done => {
        if (done >= 5 && !pauseCtrl.signal.aborted) pauseCtrl.abort();
      },
    })).rejects.toSatisfy(isDownloadPausedError);

    const cp = getDownloadCheckpoint(bookId)!;
    expect(cp.completedIndexes).toEqual([0, 1, 2, 3, 4]);

    // Simulate browser evicting section 0 from staging CacheStorage (while img0.png and sections 1..4 remain!)
    expect(mem.deleteEntry(cacheName(cp.token), copyPath(cp.token, 'sections/0'))).toBe(true);

    holdLast = false;
    fetchedSections.length = 0;
    fetchedMedia.length = 0;

    const book = await downloadBook({
      manifest,
      first: 0,
      last: 5,
      resume: true,
      signal: new AbortController().signal,
      onProgress: () => {},
    });

    // Only evicted section 0 and incomplete section 5 were fetched; sections 1..4 were NOT re-fetched!
    expect(fetchedSections.sort()).toEqual([0, 5]);
    // img0.png was still cached so only img5.png was fetched!
    expect(fetchedMedia).toEqual(['img5.png']);
    // Final published copy is 100% intact including restored section 0
    const sec0 = await readOfflinePart<RenderedSection>(book, 'sections/0');
    expect(sec0.index).toBe(0);
    expect(mem.hasEntry(cacheName(book.token), copyPath(book.token, 'sections/5'))).toBe(true);
  });

  it('intercepts low storage via storage.estimate pre-check and preserves checkpoint on QuotaExceededError during writes', async () => {
    const bookId = 'book-quota';
    const manifest = createManifest(bookId, 4, 'hash-quota');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    // 1. Pre-check rejects when remaining quota < 512 KiB
    installStorageMock({ quota: 1024 * 1024, usage: 1024 * 1024 - 100 * 1024 });
    const memPre = createMemoryCacheStorage();
    vi.stubGlobal('caches', memPre.storage);

    await expect(downloadBook({
      manifest,
      first: 0,
      last: 3,
      signal: new AbortController().signal,
      onProgress: () => {},
    })).rejects.toSatisfy(isQuotaExceededError);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getDownloadCheckpoint(bookId)).toBeUndefined();

    // 2. Write-time QuotaExceededError on chapter 4 (index 3) preserves checkpoint & staging cache for later resume
    installStorageMock({ quota: 100 * 1024 * 1024, usage: 1024 });
    let throwQuotaOnSec3 = true;
    const memWrite = createMemoryCacheStorage({
      onPut: (_name, key) => {
        if (throwQuotaOnSec3 && key.endsWith('/sections/3')) {
          throw new DOMException('Quota exceeded', 'QuotaExceededError');
        }
      },
    });
    vi.stubGlobal('caches', memWrite.storage);

    const reqLog: number[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = requestPath(input);
      if (url === `/api/books/${bookId}/manifest`) return jsonResponse(manifest);
      if (url === `/api/progress/${bookId}`) return jsonResponse({ book_id: bookId, user_id: 'u', cfi: '', percentage: 0, updated_at: '' });
      const secMatch = url.match(new RegExp(`^/api/books/${bookId}/sections/(\\d+)$`));
      if (secMatch) {
        const idx = Number(secMatch[1]);
        reqLog.push(idx);
        return jsonResponse(createSection(bookId, idx, []));
      }
      throw new Error(`Unexpected: ${url}`);
    }));

    let quotaErr: unknown;
    try {
      await downloadBook({
        manifest,
        first: 0,
        last: 3,
        signal: new AbortController().signal,
        onProgress: () => {},
      });
    } catch (error) {
      quotaErr = error;
    }

    expect(isQuotaExceededError(quotaErr)).toBe(true);
    const cp = getDownloadCheckpoint(bookId);
    expect(cp?.status).toBe('failed');
    expect(cp?.error).toContain('本机存储空间不足');
    expect(cp?.completedIndexes.length).toBeGreaterThanOrEqual(1);
    expect(memWrite.hasCache(cacheName(cp!.token))).toBe(true);

    // User frees space and resumes -> completes without re-downloading saved chapters
    const alreadyDone = new Set(cp!.completedIndexes);
    throwQuotaOnSec3 = false;
    reqLog.length = 0;

    const book = await downloadBook({
      manifest,
      first: 0,
      last: 3,
      resume: true,
      signal: new AbortController().signal,
      onProgress: () => {},
    });
    for (const doneIdx of alreadyDone) {
      expect(reqLog).not.toContain(doneIdx);
    }
    expect(getOfflineBook(bookId)?.token).toBe(book.token);
    expect(getDownloadCheckpoint(bookId)).toBeUndefined();
  });

  it('enforces multi-tab Web Lock mutual exclusion without disturbing an in-progress staging cache', async () => {
    const bookId = 'book-lock';
    const manifest = createManifest(bookId, 2, 'hash-lock');
    const mem = createMemoryCacheStorage();
    vi.stubGlobal('caches', mem.storage);
    const locks = installLockMock({ busy: true });

    const existingToken = crypto.randomUUID();
    await mem.storage.open(cacheName(existingToken));

    await expect(downloadBook({
      manifest,
      first: 0,
      last: 1,
      signal: new AbortController().signal,
      onProgress: () => {},
    })).rejects.toThrow('另一个标签页正在保存这本书');

    expect(locks.request).toHaveBeenCalledWith(
      `z-reader-download:${bookId}`,
      { ifAvailable: true },
      expect.any(Function),
    );
    expect(mem.hasCache(cacheName(existingToken))).toBe(true);

    await expect(discardDownloadCheckpoint(bookId)).rejects.toThrow('另一个标签页正在保存这本书');
    expect(mem.hasCache(cacheName(existingToken))).toBe(true);
  });

  it('rejects atomic publish, cleans staging cache and keeps old published copy when original book updates during download', async () => {
    const bookId = 'book-atomic';
    const manifestV1 = createManifest(bookId, 3, 'hash-v1');
    const manifestV2 = createManifest(bookId, 3, 'hash-v2');
    const mem = createMemoryCacheStorage();
    vi.stubGlobal('caches', mem.storage);

    const oldToken = crypto.randomUUID();
    const oldCache = await mem.storage.open(cacheName(oldToken));
    await oldCache.put(copyPath(oldToken, 'manifest'), jsonResponse(manifestV1));
    publishCopy({
      id: bookId,
      token: oldToken,
      title: '原正式副本',
      author: '测试作者',
      format: 'epub',
      hash: 'hash-v1',
      paged: false,
      first: 0,
      last: 2,
      count: 3,
      bytes: 256,
      savedAt: 1,
    });

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = requestPath(input);
      // Final verification returns updated manifestV2!
      if (url === `/api/books/${bookId}/manifest`) return jsonResponse(manifestV2);
      if (url === `/api/progress/${bookId}`) return jsonResponse({ book_id: bookId, user_id: 'u', cfi: '', percentage: 0, updated_at: '' });
      const secMatch = url.match(new RegExp(`^/api/books/${bookId}/sections/(\\d+)$`));
      if (secMatch) {
        return jsonResponse(createSection(bookId, Number(secMatch[1]), []));
      }
      throw new Error(`Unexpected: ${url}`);
    }));

    let stagingToken = '';
    await expect(downloadBook({
      manifest: manifestV1,
      first: 0,
      last: 2,
      signal: new AbortController().signal,
      onProgress: () => {
        stagingToken = getDownloadCheckpoint(bookId)?.token ?? stagingToken;
      },
    })).rejects.toThrow('下载期间原书已更新，请重新保存');

    expect(stagingToken).not.toBe('');
    expect(mem.hasCache(cacheName(stagingToken))).toBe(false);
    expect(getDownloadCheckpoint(bookId)).toBeUndefined();
    // Old published copy stays completely intact
    expect(getOfflineBook(bookId)?.token).toBe(oldToken);
    expect(mem.hasCache(cacheName(oldToken))).toBe(true);
  });

  it('bounds global concurrent media downloads to at most 4 across parallel section workers', async () => {
    const bookId = 'book-media-pool';
    const manifest = createManifest(bookId, 3, 'hash-pool');
    const mem = createMemoryCacheStorage();
    vi.stubGlobal('caches', mem.storage);

    let inFlightMedia = 0;
    let peakMedia = 0;

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = requestPath(input);
      if (url === `/api/books/${bookId}/manifest`) return jsonResponse(manifest);
      if (url === `/api/progress/${bookId}`) return jsonResponse({ book_id: bookId, user_id: 'u', cfi: '', percentage: 0, updated_at: '' });
      const secMatch = url.match(new RegExp(`^/api/books/${bookId}/sections/(\\d+)$`));
      if (secMatch) {
        const idx = Number(secMatch[1]);
        // Each of the 3 parallel sections references 3 unique images (9 total)
        return jsonResponse(createSection(bookId, idx, [
          `s${idx}-a.png`,
          `s${idx}-b.png`,
          `s${idx}-c.png`,
        ]));
      }
      const resMatch = url.match(new RegExp(`^/api/books/${bookId}/resources/(.+)$`));
      if (resMatch) {
        inFlightMedia++;
        peakMedia = Math.max(peakMedia, inFlightMedia);
        await new Promise(resolve => setTimeout(resolve, 10));
        inFlightMedia--;
        return imageResponse(resMatch[1]);
      }
      throw new Error(`Unexpected: ${url}`);
    }));

    const book = await downloadBook({
      manifest,
      first: 0,
      last: 2,
      signal: new AbortController().signal,
      onProgress: () => {},
    });

    expect(book.id).toBe(bookId);
    expect(peakMedia).toBeGreaterThan(1);
    expect(peakMedia).toBeLessThanOrEqual(4);
  });

  it('resumes paged PDF books, passes content_hash for cache-friendly text fetches, and self-heals evicted page text without re-fetching cached page images', async () => {
    const bookId = 'book-pdf-resume';
    const manifest = createManifest(bookId, 4, 'pdf-hash-1', 'paged');
    const mem = createMemoryCacheStorage();
    vi.stubGlobal('caches', mem.storage);

    const textRequests: Array<{ page: number; cacheMode?: RequestCache }> = [];
    const imageRequests: number[] = [];
    let holdAfterTwo = true;

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = requestPath(input);
      if (url === `/api/books/${bookId}/manifest`) return jsonResponse(manifest);
      if (url === `/api/progress/${bookId}`) return jsonResponse({ book_id: bookId, user_id: 'u', cfi: '', percentage: 0, updated_at: '' });
      const textMatch = url.match(new RegExp(`^/api/books/${bookId}/pages/(\\d+)/text$`));
      if (textMatch) {
        const page = Number(textMatch[1]);
        textRequests.push({ page, cacheMode: init?.cache });
        if (holdAfterTwo && page >= 2) {
          await new Promise<void>((_, reject) => {
            if (init?.signal?.aborted) reject(init.signal.reason);
            else init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
          });
        }
        return jsonResponse({ page, width: 600, height: 800, spans: [] });
      }
      const imgMatch = url.match(new RegExp(`^/api/books/${bookId}/pages/(\\d+)/image\\?w=1200$`));
      if (imgMatch) {
        const page = Number(imgMatch[1]);
        imageRequests.push(page);
        if (holdAfterTwo && page >= 2) {
          await new Promise<void>((_, reject) => {
            if (init?.signal?.aborted) reject(init.signal.reason);
            else init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
          });
        }
        return imageResponse(`page-${page}`);
      }
      throw new Error(`Unexpected: ${url}`);
    }));

    const pauseCtrl = new AbortController();
    await expect(downloadBook({
      manifest,
      first: 0,
      last: 3,
      signal: new AbortController().signal,
      pauseSignal: pauseCtrl.signal,
      onProgress: done => {
        if (done >= 2 && !pauseCtrl.signal.aborted) pauseCtrl.abort();
      },
    })).rejects.toSatisfy(isDownloadPausedError);

    const cp = getDownloadCheckpoint(bookId)!;
    expect(cp.paged).toBe(true);
    expect(cp.completedIndexes).toEqual([0, 1]);
    expect(textRequests.every(req => req.cacheMode === 'default')).toBe(true);

    // Evict page 0 text layer while keeping page 0 image and all of page 1 intact
    expect(mem.deleteEntry(cacheName(cp.token), copyPath(cp.token, 'pages/0'))).toBe(true);

    holdAfterTwo = false;
    textRequests.length = 0;
    imageRequests.length = 0;

    const book = await downloadBook({
      manifest,
      first: 0,
      last: 3,
      resume: true,
      signal: new AbortController().signal,
      onProgress: () => {},
    });

    // Page 0 text restored + pages 2, 3 fetched; page 1 skipped completely; page 0 image NOT re-fetched!
    expect(textRequests.map(r => r.page).sort()).toEqual([0, 2, 3]);
    expect(imageRequests.sort()).toEqual([2, 3]);
    expect(book.token).toBe(cp.token);
    expect(mem.hasEntry(cacheName(book.token), copyPath(book.token, 'pages/0'))).toBe(true);
    expect(mem.hasEntry(cacheName(book.token), copyPath(book.token, 'media/pages/0'))).toBe(true);
  });

  it('refuses to overwrite intact published copy when a staging section is evicted during final verification, and resumes only the missing chapter', async () => {
    const bookId = 'book-final-evict-section';
    const manifestV1 = createManifest(bookId, 6, 'hash-v1');
    const manifestV2 = createManifest(bookId, 6, 'hash-v2');
    const mem = createMemoryCacheStorage();
    vi.stubGlobal('caches', mem.storage);

    const oldToken = crypto.randomUUID();
    const oldCache = await mem.storage.open(cacheName(oldToken));
    await oldCache.put(copyPath(oldToken, 'manifest'), jsonResponse(manifestV1));
    await oldCache.put(copyPath(oldToken, 'sections/0'), jsonResponse(createSection(bookId, 0, [])));
    publishCopy({
      id: bookId,
      token: oldToken,
      title: '完整旧副本',
      author: '测试作者',
      format: 'epub',
      hash: 'hash-v1',
      paged: false,
      first: 0,
      last: 5,
      count: 6,
      bytes: 512,
      savedAt: 1,
    });

    let stagingToken = '';
    let evictOnce = true;
    let finalPhase = false;
    let finalMatchReads = 0;
    let finalKeysScans = 0;
    const requestedSections: number[] = [];

    const trackedMem = createMemoryCacheStorage({
      onMatch: () => {
        if (finalPhase) finalMatchReads++;
      },
      onKeys: () => {
        if (finalPhase) finalKeysScans++;
      },
    });
    vi.stubGlobal('caches', trackedMem.storage);
    const oldCacheTracked = await trackedMem.storage.open(cacheName(oldToken));
    await oldCacheTracked.put(copyPath(oldToken, 'manifest'), jsonResponse(manifestV1));
    await oldCacheTracked.put(copyPath(oldToken, 'sections/0'), jsonResponse(createSection(bookId, 0, [])));

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = requestPath(input);
      if (url === `/api/books/${bookId}/manifest`) {
        if (evictOnce && stagingToken) {
          evictOnce = false;
          finalPhase = true;
          expect(trackedMem.deleteEntry(cacheName(stagingToken), copyPath(stagingToken, 'sections/0'))).toBe(true);
        }
        return jsonResponse(manifestV2);
      }
      if (url === `/api/progress/${bookId}`) {
        return jsonResponse({ book_id: bookId, user_id: 'u', cfi: '', percentage: 0, updated_at: '' });
      }
      const secMatch = url.match(new RegExp(`^/api/books/${bookId}/sections/(\\d+)$`));
      if (secMatch) {
        const idx = Number(secMatch[1]);
        requestedSections.push(idx);
        return jsonResponse(createSection(bookId, idx, [`img${idx}.png`]));
      }
      const resMatch = url.match(new RegExp(`^/api/books/${bookId}/resources/(.+)$`));
      if (resMatch) {
        return imageResponse(resMatch[1]);
      }
      throw new Error(`Unexpected: ${url}`);
    }));

    await expect(downloadBook({
      manifest: manifestV2,
      first: 0,
      last: 5,
      signal: new AbortController().signal,
      onProgress: () => {
        stagingToken = getDownloadCheckpoint(bookId)?.token ?? stagingToken;
      },
    })).rejects.toThrow('部分暂存离线内容已被浏览器清理，已保留旧副本，可继续下载补全缺失项');

    // Integrity check used a single keys() index scan with 0 body match() reads!
    expect(finalKeysScans).toBe(1);
    expect(finalMatchReads).toBe(0);
    finalPhase = false;

    // Old published copy MUST remain 100% intact!
    expect(getOfflineBook(bookId)?.token).toBe(oldToken);
    expect(trackedMem.hasCache(cacheName(oldToken))).toBe(true);
    const intactOld = await readOfflinePart<RenderedSection>(getOfflineBook(bookId)!, 'sections/0');
    expect(intactOld.index).toBe(0);

    // Calibrated checkpoint drops evicted chapter 0 and keeps [1, 2, 3, 4, 5]
    const cp = getDownloadCheckpoint(bookId);
    expect(cp?.status).toBe('failed');
    expect(cp?.completedIndexes).toEqual([1, 2, 3, 4, 5]);

    // Resuming fetches ONLY chapter 0 (0 duplicate requests for chapters 1..5) and then atomically publishes
    requestedSections.length = 0;
    const getSectionSpy = vi.spyOn(api, 'getBookSection');
    const published = await downloadBook({
      manifest: manifestV2,
      first: 0,
      last: 5,
      resume: true,
      signal: new AbortController().signal,
      onProgress: () => {},
    });
    expect(getSectionSpy.mock.calls.map(call => call[1])).toEqual([0]);
    expect(requestedSections).toEqual([0]);
    expect(published.token).toBe(cp!.token);
    expect(getOfflineBook(bookId)?.token).toBe(published.token);
    expect(trackedMem.hasCache(cacheName(oldToken))).toBe(false);
    const restoredSec0 = await readOfflinePart<RenderedSection>(published, 'sections/0');
    expect(restoredSec0.index).toBe(0);
  });

  it('refuses to overwrite intact published copy when entire staging cache or manifest is lost during final verification, and cleans up invalid checkpoint', async () => {
    for (const mode of ['whole-cache', 'manifest-only'] as const) {
      localStorage.clear();
      const bookId = `book-final-evict-${mode}`;
      const manifestV1 = createManifest(bookId, 3, 'hash-v1');
      const manifestV2 = createManifest(bookId, 3, 'hash-v2');
      const mem = createMemoryCacheStorage();
      vi.stubGlobal('caches', mem.storage);

      const oldToken = crypto.randomUUID();
      const oldCache = await mem.storage.open(cacheName(oldToken));
      await oldCache.put(copyPath(oldToken, 'manifest'), jsonResponse(manifestV1));
      await oldCache.put(copyPath(oldToken, 'sections/0'), jsonResponse(createSection(bookId, 0, [])));
      publishCopy({
        id: bookId,
        token: oldToken,
        title: '完整旧副本',
        author: '测试作者',
        format: 'epub',
        hash: 'hash-v1',
        paged: false,
        first: 0,
        last: 2,
        count: 3,
        bytes: 512,
        savedAt: 1,
      });

      let stagingToken = '';
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
        const url = requestPath(input);
        if (url === `/api/books/${bookId}/manifest`) {
          if (stagingToken) {
            if (mode === 'whole-cache') {
              await mem.storage.delete(cacheName(stagingToken));
            } else {
              mem.deleteEntry(cacheName(stagingToken), copyPath(stagingToken, 'manifest'));
            }
          }
          return jsonResponse(manifestV2);
        }
        if (url === `/api/progress/${bookId}`) {
          return jsonResponse({ book_id: bookId, user_id: 'u', cfi: '', percentage: 0, updated_at: '' });
        }
        const secMatch = url.match(new RegExp(`^/api/books/${bookId}/sections/(\\d+)$`));
        if (secMatch) {
          return jsonResponse(createSection(bookId, Number(secMatch[1]), []));
        }
        throw new Error(`Unexpected: ${url}`);
      }));

      await expect(downloadBook({
        manifest: manifestV2,
        first: 0,
        last: 2,
        signal: new AbortController().signal,
        onProgress: () => {
          stagingToken = getDownloadCheckpoint(bookId)?.token ?? stagingToken;
        },
      })).rejects.toThrow('暂存离线内容已被浏览器清理，已保留旧副本，请重新保存');

      // Intact old copy untouched; invalid staging cache & checkpoint removed
      expect(getOfflineBook(bookId)?.token).toBe(oldToken);
      expect(mem.hasCache(cacheName(oldToken))).toBe(true);
      expect(getDownloadCheckpoint(bookId)).toBeUndefined();
      expect(mem.hasCache(cacheName(stagingToken))).toBe(false);
    }
  });

  it('detects missing media during final verification, calibrates checkpoint savedMedia/completedIndexes, and resumes only affected chapter', async () => {
    const bookId = 'book-final-evict-media';
    const manifestV1 = createManifest(bookId, 3, 'hash-v1');
    const manifestV2 = createManifest(bookId, 3, 'hash-v2');
    const mem = createMemoryCacheStorage();
    vi.stubGlobal('caches', mem.storage);

    const oldToken = crypto.randomUUID();
    const oldCache = await mem.storage.open(cacheName(oldToken));
    await oldCache.put(copyPath(oldToken, 'manifest'), jsonResponse(manifestV1));
    publishCopy({
      id: bookId,
      token: oldToken,
      title: '旧副本',
      author: '测试作者',
      format: 'epub',
      hash: 'hash-v1',
      paged: false,
      first: 0,
      last: 2,
      count: 3,
      bytes: 256,
      savedAt: 1,
    });

    let stagingToken = '';
    let evictOnce = true;
    const fetchedSections: number[] = [];
    const fetchedMedia: string[] = [];

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = requestPath(input);
      if (url === `/api/books/${bookId}/manifest`) {
        if (evictOnce && stagingToken) {
          evictOnce = false;
          expect(
            mem.deleteEntry(
              cacheName(stagingToken),
              copyPath(stagingToken, `media/api/books/${bookId}/resources/pic1.png`),
            ),
          ).toBe(true);
        }
        return jsonResponse(manifestV2);
      }
      if (url === `/api/progress/${bookId}`) {
        return jsonResponse({ book_id: bookId, user_id: 'u', cfi: '', percentage: 0, updated_at: '' });
      }
      const secMatch = url.match(new RegExp(`^/api/books/${bookId}/sections/(\\d+)$`));
      if (secMatch) {
        const idx = Number(secMatch[1]);
        fetchedSections.push(idx);
        return jsonResponse(createSection(bookId, idx, [`pic${idx}.png`]));
      }
      const resMatch = url.match(new RegExp(`^/api/books/${bookId}/resources/(.+)$`));
      if (resMatch) {
        fetchedMedia.push(resMatch[1]);
        return imageResponse(resMatch[1]);
      }
      throw new Error(`Unexpected: ${url}`);
    }));

    await expect(downloadBook({
      manifest: manifestV2,
      first: 0,
      last: 2,
      signal: new AbortController().signal,
      onProgress: () => {
        stagingToken = getDownloadCheckpoint(bookId)?.token ?? stagingToken;
      },
    })).rejects.toThrow('部分暂存离线内容已被浏览器清理，已保留旧副本，可继续下载补全缺失项');

    expect(getOfflineBook(bookId)?.token).toBe(oldToken);
    const cp = getDownloadCheckpoint(bookId)!;
    expect(cp.completedIndexes).toEqual([0, 2]);
    expect(cp.savedMedia).not.toContain(`media/api/books/${bookId}/resources/pic1.png`);

    fetchedSections.length = 0;
    fetchedMedia.length = 0;
    const getSectionSpy = vi.spyOn(api, 'getBookSection');
    const book = await downloadBook({
      manifest: manifestV2,
      first: 0,
      last: 2,
      resume: true,
      signal: new AbortController().signal,
      onProgress: () => {},
    });
    expect(getSectionSpy.mock.calls.map(call => call[1])).toEqual([1]);
    expect(fetchedMedia).toEqual(['pic1.png']);
    expect(getOfflineBook(bookId)?.token).toBe(book.token);
    expect(
      mem.hasEntry(cacheName(book.token), copyPath(book.token, `media/api/books/${bookId}/resources/pic1.png`)),
    ).toBe(true);
  });

  it('does not throw DownloadPausedError or leak orphan staging cache when checkpoint persistence fails on pause (quota & security)', async () => {
    for (const errName of ['QuotaExceededError', 'SecurityError'] as const) {
      localStorage.clear();
      const bookId = `book-cp-pause-${errName}`;
      const manifest = createManifest(bookId, 4, `hash-${errName}`);
      const mem = createMemoryCacheStorage();
      vi.stubGlobal('caches', mem.storage);

      const nativeSetItem = localStorage.setItem.bind(localStorage);
      const setItemSpy = vi.spyOn(localStorage, 'setItem').mockImplementation((key: string, value: string) => {
        if (key.includes('z-reader-download-checkpoint:')) {
          throw new DOMException(errName, errName);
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
          return jsonResponse(createSection(bookId, idx, []));
        }
        throw new Error(`Unexpected: ${url}`);
      }));

      const pauseCtrl = new AbortController();
      let caught: unknown;
      try {
        await downloadBook({
          manifest,
          first: 0,
          last: 3,
          signal: new AbortController().signal,
          pauseSignal: pauseCtrl.signal,
          onProgress: done => {
            if (done >= 2 && !pauseCtrl.signal.aborted) pauseCtrl.abort();
          },
        });
      } catch (error) {
        caught = error;
      } finally {
        setItemSpy.mockRestore();
      }

      expect(isDownloadPausedError(caught)).toBe(false);
      expect(caught).toBeInstanceOf(CheckpointPersistError);
      expect(isCheckpointPersistError(caught)).toBe(true);
      if (isCheckpointPersistError(caught)) {
        expect(caught.reason).toBe(errName === 'QuotaExceededError' ? 'quota' : 'security');
      }
      expect(isQuotaExceededError(caught)).toBe(errName === 'QuotaExceededError');
      expect(getDownloadCheckpoint(bookId)).toBeUndefined();
      expect(await mem.storage.keys()).toEqual([]);
    }
  });

  it('handles checkpoint write failure on network error without leaking orphan cache and preserves existing checkpoint when only update fails', async () => {
    // Part A: fresh download fails due to network error AND checkpoint write hits quota ->
    // keeps old copy intact, deletes orphan staging cache, throws CheckpointPersistError, recovers when space is freed.
    const bookId = 'book-cp-fail-recovery';
    const manifestV1 = createManifest(bookId, 3, 'hash-v1');
    const manifestV2 = createManifest(bookId, 3, 'hash-v2');
    const mem = createMemoryCacheStorage();
    vi.stubGlobal('caches', mem.storage);

    const oldToken = crypto.randomUUID();
    const oldCache = await mem.storage.open(cacheName(oldToken));
    await oldCache.put(copyPath(oldToken, 'manifest'), jsonResponse(manifestV1));
    publishCopy({
      id: bookId,
      token: oldToken,
      title: '旧副本',
      author: '测试作者',
      format: 'epub',
      hash: 'hash-v1',
      paged: false,
      first: 0,
      last: 2,
      count: 3,
      bytes: 256,
      savedAt: 1,
    });

    let blockCheckpoint = true;
    const nativeSetItem = localStorage.setItem.bind(localStorage);
    const setItemSpy = vi.spyOn(localStorage, 'setItem').mockImplementation((key: string, value: string) => {
      if (blockCheckpoint && key.includes('z-reader-download-checkpoint:')) {
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      }
      return nativeSetItem(key, value);
    });

    let failSection1 = true;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = requestPath(input);
      if (url === `/api/books/${bookId}/manifest`) return jsonResponse(manifestV2);
      if (url === `/api/progress/${bookId}`) return jsonResponse({ book_id: bookId, user_id: 'u', cfi: '', percentage: 0, updated_at: '' });
      const secMatch = url.match(new RegExp(`^/api/books/${bookId}/sections/(\\d+)$`));
      if (secMatch) {
        const idx = Number(secMatch[1]);
        if (failSection1 && idx >= 1) throw new TypeError('Failed to fetch');
        return jsonResponse(createSection(bookId, idx, []));
      }
      throw new Error(`Unexpected: ${url}`);
    }));

    let failCaught: unknown;
    try {
      await downloadBook({
        manifest: manifestV2,
        first: 0,
        last: 2,
        signal: new AbortController().signal,
        onProgress: () => {},
      });
    } catch (error) {
      failCaught = error;
    }

    expect(isCheckpointPersistError(failCaught)).toBe(true);
    expect(isQuotaExceededError(failCaught)).toBe(true);
    expect(getOfflineBook(bookId)?.token).toBe(oldToken);
    expect(getDownloadCheckpoint(bookId)).toBeUndefined();
    // Only the intact old published cache remains (0 orphan staging caches!)
    expect(await mem.storage.keys()).toEqual([cacheName(oldToken)]);

    // After freeing space and network recovery, retry succeeds cleanly
    blockCheckpoint = false;
    failSection1 = false;
    const recovered = await downloadBook({
      manifest: manifestV2,
      first: 0,
      last: 2,
      signal: new AbortController().signal,
      onProgress: () => {},
    });
    expect(getOfflineBook(bookId)?.token).toBe(recovered.token);

    // Part B: resuming an ALREADY persisted checkpoint when subsequent pause write fails ->
    // throws CheckpointPersistError (NOT DownloadPausedError) AND keeps the valid persisted cache intact!
    const bookIdB = 'book-cp-update-fail';
    const manifestB = createManifest(bookIdB, 4, 'hash-b');
    let holdAfterTwo = true;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = requestPath(input);
      if (url === `/api/books/${bookIdB}/manifest`) return jsonResponse(manifestB);
      const secMatch = url.match(new RegExp(`^/api/books/${bookIdB}/sections/(\\d+)$`));
      if (secMatch) {
        const idx = Number(secMatch[1]);
        if (holdAfterTwo && idx >= 2) {
          await new Promise<void>((_, reject) => {
            if (init?.signal?.aborted) reject(init.signal.reason);
            else init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
          });
        }
        return jsonResponse(createSection(bookIdB, idx, []));
      }
      throw new Error(`Unexpected: ${url}`);
    }));

    // Pause once normally so checkpoint is persisted
    const pause1 = new AbortController();
    await expect(downloadBook({
      manifest: manifestB,
      first: 0,
      last: 3,
      signal: new AbortController().signal,
      pauseSignal: pause1.signal,
      onProgress: done => {
        if (done >= 2 && !pause1.signal.aborted) pause1.abort();
      },
    })).rejects.toSatisfy(isDownloadPausedError);

    const persistedCp = getDownloadCheckpoint(bookIdB)!;
    expect(persistedCp.completedIndexes).toEqual([0, 1]);
    expect(mem.hasCache(cacheName(persistedCp.token))).toBe(true);

    // Now block checkpoint writes and resume + pause again
    blockCheckpoint = true;
    holdAfterTwo = true;
    const pause2 = new AbortController();
    let secondPauseErr: unknown;
    try {
      await downloadBook({
        manifest: manifestB,
        first: 0,
        last: 3,
        resume: true,
        signal: new AbortController().signal,
        pauseSignal: pause2.signal,
        onProgress: () => {
          if (!pause2.signal.aborted) pause2.abort();
        },
      });
    } catch (error) {
      secondPauseErr = error;
    } finally {
      setItemSpy.mockRestore();
    }

    expect(isDownloadPausedError(secondPauseErr)).toBe(false);
    expect(isCheckpointPersistError(secondPauseErr)).toBe(true);
    // Persisted checkpoint and its backing staging cache remain intact (no dangling checkpoint!)
    expect(getDownloadCheckpoint(bookIdB)?.token).toBe(persistedCp.token);
    expect(mem.hasCache(cacheName(persistedCp.token))).toBe(true);
  });
});
