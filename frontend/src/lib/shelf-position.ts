import { getAccessGeneration } from '@/lib/library-access';
import type { Book, BookPage } from '@/lib/api';

export interface ShelfAnchor {
  id: string;
  index: number;
  top: number;
  end: number;
}

// A single in-tab return path. Neither book metadata nor opaque cursors go into history.
const MAX_BOOKS = 12_000;
const RETURN_TTL = 15 * 60_000;

interface ShelfSnapshot {
  query: string;
  books: Book[];
  cursors: Map<string, string>;
}

interface ShelfCheckpoint extends ShelfSnapshot {
  start: number;
  cursor: string;
}

let snapshot: (ShelfSnapshot & { generation: string | null; expires: number }) | undefined;
let expiryTimer: ReturnType<typeof setTimeout> | undefined;

function clearSnapshot() {
  clearTimeout(expiryTimer);
  snapshot = undefined;
}

export function takeShelfSnapshot(query: string, anchor: ShelfAnchor | null): ShelfCheckpoint | undefined {
  const saved = snapshot;
  clearSnapshot();
  if (!anchor || !saved || saved.expires <= Date.now() || saved.query !== query ||
      saved.generation !== getAccessGeneration() || saved.books[anchor.index]?.id !== anchor.id) {
    return;
  }
  // Leave room for overscan above the old viewport, even at a page boundary.
  for (let start = anchor.index - 16; start > 0; start--) {
    const cursor = saved.cursors.get(saved.books[start - 1].id);
    if (cursor) return { ...saved, start, cursor };
  }
}

// The head can change when reading moves a book to the front. Join only at a
// shared boundary, keeping the displaced last book and dropping promoted IDs.
export function joinShelfPages(
  saved: ShelfCheckpoint, first: BookPage, tail: BookPage,
) {
  const boundary = first.books.at(-1);
  if (!boundary || !first.next_cursor || !tail.books.length) return;
  const headEnd = saved.books.findIndex(book => book.id === boundary.id) + 1;
  if (!headEnd || headEnd >= saved.start) return;
  const seen = new Set(first.books.map(book => book.id));
  for (const book of tail.books) {
    if (seen.has(book.id)) return;
    seen.add(book.id);
  }
  const books = first.books.slice();
  for (let i = headEnd; i < saved.start; i++) {
    const book = saved.books[i];
    if (!seen.has(book.id)) books.push(book);
  }
  const end = books.length;
  books.push(...tail.books);
  return { books, end, cursor: first.next_cursor };
}

function validIndex(index: number) {
  return Number.isSafeInteger(index) && index >= 0 && index < 0xffffffff;
}

// Keep only the visible position on this history entry, never a copy of the book list.
export function rememberShelfPosition(
  openedId: string, recentReadOrder: boolean, shelf?: ShelfSnapshot,
) {
  clearSnapshot();
  let anchor: ShelfAnchor | null = null;
  let end = 0;
  if (window.scrollY > 0) {
    for (const item of document.querySelectorAll<HTMLElement>('[data-shelf-item]')) {
      const rect = item.getBoundingClientRect();
      if (!Number.isFinite(rect.top) || rect.bottom <= 0 || rect.top >= window.innerHeight) continue;
      const { shelfItem: id, shelfIndex } = item.dataset;
      if (!id?.trim() || !shelfIndex?.trim()) continue;
      const index = Number(shelfIndex);
      if (!validIndex(index)) continue;
      end = Math.max(end, index + 1);
      // Reading can move the opened book to the front. Prefer a visible neighbour then.
      if (!anchor || (recentReadOrder ? anchor.id === openedId : id === openedId)) {
        anchor = { id, index, top: rect.top, end: 0 };
      }
    }
  }
  if (anchor) anchor.end = end;
  const entry = anchor && { anchor, generation: getAccessGeneration(), search: location.search };
  try {
    history.replaceState({ ...history.state, zrShelfPosition: entry }, '');
    if (entry && shelf && shelf.books.length <= MAX_BOOKS && shelf.cursors.size <= MAX_BOOKS &&
        shelf.books[entry.anchor.index]?.id === entry.anchor.id) {
      snapshot = { ...shelf, generation: entry.generation, expires: Date.now() + RETURN_TTL };
      expiryTimer = setTimeout(clearSnapshot, RETURN_TTL);
    }
  } catch {
    // History storage can be restricted; opening the book still takes precedence.
  }
}

export function readShelfPosition(): ShelfAnchor | null {
  try {
    const entry = history.state?.zrShelfPosition;
    if (!entry || entry.search !== location.search || entry.generation !== getAccessGeneration()) {
      return null;
    }
    const anchor = entry.anchor;
    if (!anchor || typeof anchor.id !== 'string' || !anchor.id.trim() ||
        !validIndex(anchor.index) || !Number.isFinite(anchor.top) ||
        !Number.isSafeInteger(anchor.end) || anchor.end <= anchor.index ||
        anchor.end > 0xffffffff) return null;
    return { id: anchor.id, index: anchor.index, top: anchor.top, end: anchor.end };
  } catch {
    return null;
  }
}
