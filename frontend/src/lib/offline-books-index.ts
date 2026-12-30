import { accessStorageKey, getAccessGeneration } from '@/lib/library-access';
import type { Progress } from '@/lib/api';

const INDEX = 'z-reader-offline-book:';
const COPY_PREFIX = 'z-reader-copy-v1-';
const STAGING = 'z-reader-downloading:';
const CHECKPOINT = 'z-reader-download-checkpoint:';
export const OFFLINE_BOOK_TOKEN_RE = /^[a-f0-9-]{36}$/;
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

export function offlineBookIndexKey(id: string) {
  return accessStorageKey(INDEX + id, getAccessGeneration());
}

export function clearOfflineBooks() {
  try {
    const gen = getAccessGeneration();
    const prefix = accessStorageKey(INDEX, gen);
    const staging = accessStorageKey(STAGING, gen);
    const checkpoint = accessStorageKey(CHECKPOINT, gen);
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i);
      if (key?.startsWith(prefix) || key?.startsWith(staging) || key?.startsWith(checkpoint)) {
        localStorage.removeItem(key);
      }
    }
    if (typeof window !== 'undefined') window.dispatchEvent(new Event(OFFLINE_BOOKS_CHANGED));
  } catch {
    // The generation still rotates even if storage is blocked.
  }
  if (typeof caches !== 'undefined') {
    void caches.keys().then(names => Promise.all(names.filter(name => name.startsWith(COPY_PREFIX))
      .map(name => caches.delete(name)))).catch(() => {});
  }
}

export function getOfflineBook(id: string): OfflineBook | undefined {
  try {
    const raw = localStorage.getItem(offlineBookIndexKey(id));
    if (!raw) return;
    const book: OfflineBook = JSON.parse(raw);
    if (book.id === id && OFFLINE_BOOK_TOKEN_RE.test(book.token)) return book;
  } catch {
    // Restricted storage must not block online reading.
  }
}

export function listOfflineBooks(): OfflineBook[] {
  const prefix = offlineBookIndexKey('');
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
    localStorage.setItem(offlineBookIndexKey(id), JSON.stringify(book));
  } catch {
    // An online save is still valid when the local copy cannot be refreshed.
  }
}

export function copyPath(token: string, path: string) {
  return `/_zr_read/${token}/${path}`;
}

export function hasOfflineSection(book: OfflineBook, index: number) {
  return index >= book.first && index <= book.last;
}
