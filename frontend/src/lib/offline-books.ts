import { accessStorageKey, getAccessGeneration } from '@/lib/library-access';
import { t } from '@/locales';
import type { Progress } from '@/lib/api';
import type { BookManifest, RenderedPDFPageText, RenderedSection } from '@/lib/types';

const COPY_PREFIX = 'z-reader-copy-v1-';
const INDEX = 'z-reader-offline-book:';
export const OFFLINE_BOOKS_CHANGED = 'z-reader-offline-books-changed';

export interface OfflineBook {
  id: string;
  token: string;
  title: string;
  author: string;
  format: string;
  hash?: string;
  paged: boolean;
  first: number;
  last: number;
  count: number;
  bytes: number;
  savedAt: number;
  progress?: Pick<Progress, 'cfi' | 'percentage' | 'updated_at'>;
}

function indexKey(id: string) {
  return accessStorageKey(INDEX + id, getAccessGeneration());
}

export function getOfflineBook(id: string): OfflineBook | undefined {
  try {
    const raw = localStorage.getItem(indexKey(id));
    if (!raw) return;
    const book: OfflineBook = JSON.parse(raw);
    if (book.id === id && /^[a-f0-9-]{36}$/.test(book.token)) return book;
  } catch {
    // Restricted storage must not block online reading.
  }
}

export function listOfflineBooks() {
  const prefix = indexKey('');
  const books: OfflineBook[] = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(prefix)) continue;
      const book = getOfflineBook(key.slice(prefix.length));
      if (book) books.push(book);
    }
  } catch {
    return [];
  }
  return books.sort((a, b) => b.savedAt - a.savedAt);
}

export function updateOfflinePosition(id: string, progress: Progress | null) {
  const book = getOfflineBook(id);
  if (!book) return;
  if (progress?.cfi) {
    const { cfi, percentage, updated_at } = progress;
    book.progress = { cfi, percentage, updated_at };
  } else {
    delete book.progress;
  }
  try {
    localStorage.setItem(indexKey(id), JSON.stringify(book));
  } catch {
    // An online save is still valid when the local copy cannot be refreshed.
  }
}

export function cacheName(token: string) {
  return COPY_PREFIX + token;
}

export function copyPath(token: string, path: string) {
  return `/_zr_read/${token}/${path}`;
}

export function hasOfflineSection(book: OfflineBook, index: number) {
  return index >= book.first && index <= book.last;
}

export async function readOfflinePart<T extends BookManifest | RenderedSection | RenderedPDFPageText>(
  book: OfflineBook, path: string, signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  const hit = await caches.match(copyPath(book.token, path), { cacheName: cacheName(book.token) });
  if (!hit) throw new Error(t('离线内容已被浏览器清理，请联网后重新保存'));
  const data = await hit.json() as T;
  signal?.throwIfAborted();
  if (getOfflineBook(book.id)?.token !== book.token) throw new Error(t('离线副本已更改，请重新打开'));
  return data;
}

function changed() {
  window.dispatchEvent(new Event(OFFLINE_BOOKS_CHANGED));
}

export async function discardCopy(token: string) {
  if (typeof caches !== 'undefined') await caches.delete(cacheName(token));
}

// A fresh namespace keeps a failed replacement from damaging the previous download.
// This marker also lets logout or deletion cancel an in-flight download in another tab.
function stagingKey(id: string) {
  return accessStorageKey(`z-reader-downloading:${id}`, getAccessGeneration());
}

export function stageCopy(id: string, token: string) {
  const key = stagingKey(id);
  const abandoned = localStorage.getItem(key);
  localStorage.setItem(key, token);
  if (abandoned) void discardCopy(abandoned);
  return () => localStorage.getItem(key) === token;
}

export function releaseStage(id: string, token: string) {
  const key = stagingKey(id);
  if (localStorage.getItem(key) === token) localStorage.removeItem(key);
}

export function publishCopy(book: OfflineBook) {
  const previous = getOfflineBook(book.id);
  localStorage.setItem(indexKey(book.id), JSON.stringify(book));
  changed();
  if (previous) void discardCopy(previous.token);
}

export async function removeOfflineBook(id: string) {
  const book = getOfflineBook(id);
  try {
    const key = stagingKey(id);
    const staging = localStorage.getItem(key);
    if (staging) localStorage.removeItem(key);
    if (book) localStorage.removeItem(indexKey(id));
    if (book || staging) changed();
    if (staging) await discardCopy(staging);
    if (book) await discardCopy(book.token);
  } catch {
    // The browser may have revoked storage access during a server-side deletion.
  }
}

export function clearOfflineBooks() {
  try {
    const prefix = indexKey('');
    const staging = stagingKey('');
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i);
      if (key?.startsWith(prefix) || key?.startsWith(staging)) localStorage.removeItem(key);
    }
    changed();
  } catch {
    // The generation still rotates even if storage is blocked.
  }
  if (typeof caches !== 'undefined') {
    void caches.keys().then(names => Promise.all(names.filter(name => name.startsWith(COPY_PREFIX))
      .map(name => caches.delete(name)))).catch(() => {});
  }
}
