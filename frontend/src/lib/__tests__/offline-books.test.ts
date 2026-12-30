import { afterEach, expect, it, vi } from 'vitest';
import { localizeSection } from '@/lib/offline-download';
import {
  cacheName,
  clearDownloadCheckpoint,
  clearOfflineBooks,
  copyPath,
  getDownloadCheckpoint,
  getOfflineBook,
  hasOfflineSection,
  listDownloadCheckpoints,
  listOfflineBooks,
  OFFLINE_BOOKS_CHANGED,
  publishCopy,
  removeOfflineBook,
  saveDownloadCheckpoint,
  stageCopy,
  updateOfflinePosition,
} from '@/lib/offline-books';
import * as offlineBooksIndex from '@/lib/offline-books-index';
import { ACCESS_GENERATION_KEY } from '@/lib/library-access';
import type { OfflineDownloadCheckpoint } from '@/lib/offline-books';

const token = crypto.randomUUID();

function createCheckpoint(
  overrides: Partial<OfflineDownloadCheckpoint> = {},
): OfflineDownloadCheckpoint {
  return {
    id: 'book-1',
    token: crypto.randomUUID(),
    title: '三体',
    author: '刘慈欣',
    format: 'epub',
    hash: 'hash-v1',
    paged: false,
    first: 0,
    last: 5,
    count: 6,
    completedIndexes: [0, 2, 1],
    savedMedia: ['media/api/books/book-1/resources/a.png'],
    bytes: 2048,
    status: 'paused',
    updatedAt: 1000,
    ...overrides,
  };
}

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('rewrites only the selected book’s resources without changing body text or locators', () => {
  const base = '/api/books/1/resources/';
  const urls = new Set<string>();
  const section = localizeSection({
    index: 0, char_count: 30, block_count: 1,
    html: `<p>${base}figure</p><img src="${base}pic?v=2" srcset="${base}pic?v=2 1x, ${base}hd 2x"><img src="/api/books/2/resources/private"><a href="zr:v1:sec=3">jump</a>`,
    css: `@font-face {src: url('${base}font.woff2')} .a {background:url(${base}../../private)}`,
  }, '1', token, urls);
  expect([...urls].sort()).toEqual(['font.woff2', 'hd', 'pic?v=2'].map(path => base + path));
  expect(section.html).toContain(`<p>${base}figure</p>`);
  expect(section.html).toContain(`/_zr_read/${token}/media${base}hd 2x`);
  expect(section.html).toContain('href="zr:v1:sec=3"');
  expect(section.css).toContain(`/_zr_read/${token}/media${base}font.woff2`);
});

it('keeps an existing copy while staging, isolates access and cancels pending writes on removal', async () => {
  const del = vi.fn().mockResolvedValue(true);
  vi.stubGlobal('caches', { delete: del });
  publishCopy({ id: 'a', title: 'Book', author: '', format: 'epub', token,
    paged: false, first: 0, last: 1, count: 2, bytes: 42, savedAt: 1 });
  const active = stageCopy('a', 'next');
  updateOfflinePosition('a', { cfi: 'zr:v1:sec=1', percentage: 60, updated_at: 'version', book_id: 'a', user_id: '' });
  expect(getOfflineBook('a')?.progress?.cfi).toBe('zr:v1:sec=1');
  localStorage.setItem(ACCESS_GENERATION_KEY, 'other');
  expect(getOfflineBook('a')).toBeUndefined();
  localStorage.removeItem(ACCESS_GENERATION_KEY);
  await removeOfflineBook('a');
  expect(active()).toBe(false);
  expect(getOfflineBook('a')).toBeUndefined();
  expect(del).toHaveBeenCalledWith(`z-reader-copy-v1-${token}`);
});

it('persists, normalizes, lists and isolates download checkpoints per accessGeneration', () => {
  const onChange = vi.fn();
  window.addEventListener(OFFLINE_BOOKS_CHANGED, onChange);
  try {
    const older = createCheckpoint({ id: 'book-a', updatedAt: 100, completedIndexes: [2, 0, 2] });
    const newer = createCheckpoint({
      id: 'book-b',
      updatedAt: 500,
      status: 'failed',
      error: '网络中断',
      completedIndexes: [1, 0],
      savedMedia: ['media/b.png', 'media/a.png', 'media/a.png'],
    });
    expect(saveDownloadCheckpoint(older)).toMatchObject({ ok: true });
    expect(saveDownloadCheckpoint(newer)).toMatchObject({ ok: true });
    expect(onChange).toHaveBeenCalledTimes(2);

    const loadedA = getDownloadCheckpoint('book-a');
    expect(loadedA?.completedIndexes).toEqual([0, 2]);
    const loadedB = getDownloadCheckpoint('book-b');
    expect(loadedB?.savedMedia).toEqual(['media/a.png', 'media/b.png']);
    expect(loadedB?.error).toBe('网络中断');

    expect(listDownloadCheckpoints().map(item => item.id)).toEqual(['book-b', 'book-a']);

    localStorage.setItem(ACCESS_GENERATION_KEY, 'gen-2');
    expect(getDownloadCheckpoint('book-a')).toBeUndefined();
    expect(listDownloadCheckpoints()).toEqual([]);

    localStorage.removeItem(ACCESS_GENERATION_KEY);
    expect(listDownloadCheckpoints()).toHaveLength(2);
  } finally {
    window.removeEventListener(OFFLINE_BOOKS_CHANGED, onChange);
  }
});

it('reuses staging cache when stageCopy matches checkpoint token and discards stale cache on new token', () => {
  const del = vi.fn().mockResolvedValue(true);
  vi.stubGlobal('caches', { delete: del });
  const publishedToken = crypto.randomUUID();
  const cpToken = crypto.randomUUID();
  const nextToken = crypto.randomUUID();

  publishCopy({
    id: 'book-1', title: 'Book', author: '', format: 'epub', token: publishedToken,
    paged: false, first: 0, last: 5, count: 6, bytes: 100, savedAt: 1,
  });
  saveDownloadCheckpoint(createCheckpoint({ id: 'book-1', token: cpToken }));

  // First stage + simulated crash leaving staging key on cpToken
  const firstActive = stageCopy('book-1', cpToken);
  expect(firstActive()).toBe(true);
  expect(del).not.toHaveBeenCalled();

  // Resuming with the same checkpoint token must NOT delete its staging cache or checkpoint
  const resumedActive = stageCopy('book-1', cpToken);
  expect(resumedActive()).toBe(true);
  expect(del).not.toHaveBeenCalled();
  expect(getDownloadCheckpoint('book-1')?.token).toBe(cpToken);

  // Starting over with a new token discards the old checkpoint staging cache, keeping published copy intact
  const freshActive = stageCopy('book-1', nextToken);
  expect(freshActive()).toBe(true);
  expect(del).toHaveBeenCalledTimes(1);
  expect(del).toHaveBeenCalledWith(cacheName(cpToken));
  expect(getDownloadCheckpoint('book-1')).toBeUndefined();
  expect(getOfflineBook('book-1')?.token).toBe(publishedToken);
});

it('cleans checkpoints and staging caches on clearDownloadCheckpoint, publishCopy, removeOfflineBook and clearOfflineBooks', async () => {
  const existingCaches = new Set<string>();
  const del = vi.fn(async (name: string) => existingCaches.delete(name));
  const keys = vi.fn(async () => [...existingCaches]);
  vi.stubGlobal('caches', { delete: del, keys });

  const oldPublishedToken = crypto.randomUUID();
  const cpToken = crypto.randomUUID();
  existingCaches.add(cacheName(oldPublishedToken));
  existingCaches.add(cacheName(cpToken));

  publishCopy({
    id: 'book-1', title: 'Old', author: '', format: 'epub', token: oldPublishedToken,
    paged: false, first: 0, last: 5, count: 6, bytes: 100, savedAt: 1,
  });
  saveDownloadCheckpoint(createCheckpoint({ id: 'book-1', token: cpToken }));
  stageCopy('book-1', cpToken);

  // clearDownloadCheckpoint(..., true) discards staging cache without harming published copy
  await clearDownloadCheckpoint('book-1', true);
  expect(getDownloadCheckpoint('book-1')).toBeUndefined();
  expect(getOfflineBook('book-1')?.token).toBe(oldPublishedToken);
  expect(existingCaches.has(cacheName(cpToken))).toBe(false);
  expect(existingCaches.has(cacheName(oldPublishedToken))).toBe(true);

  // publishCopy removes checkpoint and discards old published copy
  const newToken = crypto.randomUUID();
  existingCaches.add(cacheName(newToken));
  saveDownloadCheckpoint(createCheckpoint({ id: 'book-1', token: newToken }));
  publishCopy({
    id: 'book-1', title: 'New', author: '', format: 'epub', token: newToken,
    paged: false, first: 0, last: 5, count: 6, bytes: 200, savedAt: 2,
  });
  expect(getDownloadCheckpoint('book-1')).toBeUndefined();
  expect(getOfflineBook('book-1')?.token).toBe(newToken);
  expect(del).toHaveBeenCalledWith(cacheName(oldPublishedToken));

  // removeOfflineBook removes both published copy and checkpoint
  const cpToken2 = crypto.randomUUID();
  existingCaches.add(cacheName(cpToken2));
  saveDownloadCheckpoint(createCheckpoint({ id: 'book-1', token: cpToken2 }));
  await removeOfflineBook('book-1');
  expect(getOfflineBook('book-1')).toBeUndefined();
  expect(getDownloadCheckpoint('book-1')).toBeUndefined();
  expect(existingCaches.has(cacheName(cpToken2))).toBe(false);
  expect(existingCaches.has(cacheName(newToken))).toBe(false);

  // clearOfflineBooks clears all checkpoints and caches
  const cpToken3 = crypto.randomUUID();
  existingCaches.add(cacheName(cpToken3));
  saveDownloadCheckpoint(createCheckpoint({ id: 'book-2', token: cpToken3 }));
  clearOfflineBooks();
  expect(getDownloadCheckpoint('book-2')).toBeUndefined();
  expect(listDownloadCheckpoints()).toEqual([]);
  await vi.waitFor(() => {
    expect(existingCaches.has(cacheName(cpToken3))).toBe(false);
  });
});

it('recovers from tight localStorage quota via compact checkpoint serialization and reports unrecoverable quota/security/invalid failures explicitly', () => {
  const onChange = vi.fn();
  window.addEventListener(OFFLINE_BOOKS_CHANGED, onChange);
  try {
    // 1. Invalid checkpoint fails with reason 'invalid'
    const invalidRes = saveDownloadCheckpoint(createCheckpoint({ first: 5, last: 2 }));
    expect(invalidRes).toEqual({ ok: false, reason: 'invalid' });
    expect(onChange).not.toHaveBeenCalled();

    // 2. Tight quota recovers by dropping error and savedMedia to fit smaller JSON
    const nativeSetItem = localStorage.setItem.bind(localStorage);
    const bigMedia = Array.from({ length: 40 }, (_, i) => `media/api/books/book-compact/resources/img-${i}.png`);
    const bigCp = createCheckpoint({
      id: 'book-compact',
      status: 'failed',
      error: '很长的错误详情'.repeat(40),
      savedMedia: bigMedia,
    });
    const minimalApproxLength = JSON.stringify({
      ...bigCp,
      error: undefined,
      savedMedia: [],
    }).length + 20;

    const setItemSpy = vi.spyOn(localStorage, 'setItem').mockImplementation((key: string, value: string) => {
      if (value.length > minimalApproxLength) {
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      }
      return nativeSetItem(key, value);
    });

    const compactRes = saveDownloadCheckpoint(bigCp);
    expect(compactRes.ok).toBe(true);
    if (compactRes.ok) {
      expect(compactRes.compacted).toBe(true);
      expect(compactRes.checkpoint.error).toBeUndefined();
      expect(compactRes.checkpoint.savedMedia).toEqual([]);
    }
    expect(getDownloadCheckpoint('book-compact')?.savedMedia).toEqual([]);
    expect(getDownloadCheckpoint('book-compact')?.completedIndexes).toEqual([0, 1, 2]);
    expect(onChange).toHaveBeenCalledTimes(1);

    // 3. Completely full localStorage NEVER silently succeeds -> returns reason 'quota'
    setItemSpy.mockImplementation(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError');
    });
    const quotaFail = saveDownloadCheckpoint(createCheckpoint({ id: 'book-quota-full', error: 'err' }));
    expect(quotaFail.ok).toBe(false);
    if (!quotaFail.ok) {
      expect(quotaFail.reason).toBe('quota');
      expect(quotaFail.error).toBeInstanceOf(DOMException);
    }
    expect(getDownloadCheckpoint('book-quota-full')).toBeUndefined();
    expect(onChange).toHaveBeenCalledTimes(1);

    // 4. SecurityError returns reason 'security' without retrying
    setItemSpy.mockImplementation(() => {
      throw new DOMException('Storage blocked', 'SecurityError');
    });
    const secFail = saveDownloadCheckpoint(createCheckpoint({ id: 'book-sec-blocked' }));
    expect(secFail.ok).toBe(false);
    if (!secFail.ok) {
      expect(secFail.reason).toBe('security');
    }
    expect(getDownloadCheckpoint('book-sec-blocked')).toBeUndefined();
    expect(onChange).toHaveBeenCalledTimes(1);
  } finally {
    window.removeEventListener(OFFLINE_BOOKS_CHANGED, onChange);
  }
});

it('exposes lightweight synchronous index helpers from offline-books-index without Cache Storage', () => {
  vi.stubGlobal('caches', undefined);
  expect(getOfflineBook).toBe(offlineBooksIndex.getOfflineBook);
  expect(listOfflineBooks).toBe(offlineBooksIndex.listOfflineBooks);
  expect(updateOfflinePosition).toBe(offlineBooksIndex.updateOfflinePosition);
  expect(copyPath).toBe(offlineBooksIndex.copyPath);
  expect(hasOfflineSection).toBe(offlineBooksIndex.hasOfflineSection);
  expect(OFFLINE_BOOKS_CHANGED).toBe(offlineBooksIndex.OFFLINE_BOOKS_CHANGED);

  const olderToken = crypto.randomUUID();
  const newerToken = crypto.randomUUID();
  const older: offlineBooksIndex.OfflineBook = {
    id: 'idx-1', token: olderToken, title: 'Older', author: 'A', format: 'epub',
    paged: false, first: 1, last: 4, count: 6, bytes: 100, savedAt: 100,
  };
  const newer: offlineBooksIndex.OfflineBook = {
    id: 'idx-2', token: newerToken, title: 'Newer', author: 'B', format: 'pdf',
    paged: true, first: 0, last: 2, count: 3, bytes: 200, savedAt: 200,
  };
  localStorage.setItem(offlineBooksIndex.offlineBookIndexKey('idx-1'), JSON.stringify(older));
  localStorage.setItem(offlineBooksIndex.offlineBookIndexKey('idx-2'), JSON.stringify(newer));
  localStorage.setItem(
    offlineBooksIndex.offlineBookIndexKey('invalid'),
    JSON.stringify({ ...older, id: 'invalid', token: 'not-a-uuid' }),
  );

  expect(offlineBooksIndex.listOfflineBooks().map(item => item.id)).toEqual(['idx-2', 'idx-1']);
  expect(offlineBooksIndex.getOfflineBook('invalid')).toBeUndefined();
  expect(offlineBooksIndex.copyPath(olderToken, 'manifest')).toBe(`/_zr_read/${olderToken}/manifest`);
  expect(offlineBooksIndex.hasOfflineSection(older, 0)).toBe(false);
  expect(offlineBooksIndex.hasOfflineSection(older, 1)).toBe(true);
  expect(offlineBooksIndex.hasOfflineSection(older, 4)).toBe(true);
  expect(offlineBooksIndex.hasOfflineSection(older, 5)).toBe(false);

  offlineBooksIndex.updateOfflinePosition('idx-1', {
    book_id: 'idx-1', user_id: '', cfi: 'zr:v1:sec=2', percentage: 45, updated_at: 'v1',
  });
  expect(offlineBooksIndex.getOfflineBook('idx-1')?.progress).toEqual({
    cfi: 'zr:v1:sec=2', percentage: 45, updated_at: 'v1',
  });
  offlineBooksIndex.updateOfflinePosition('idx-1', null);
  expect(offlineBooksIndex.getOfflineBook('idx-1')?.progress).toBeUndefined();
});
