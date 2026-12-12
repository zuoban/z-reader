import { getAccessGeneration } from '@/lib/library-access';

export interface ShelfAnchor {
  id: string;
  index: number;
  top: number;
  end: number;
}

function validIndex(index: number) {
  return Number.isSafeInteger(index) && index >= 0 && index < 0xffffffff;
}

// Keep only the visible position on this history entry, never a copy of the book list.
export function rememberShelfPosition(openedId: string, recentReadOrder: boolean) {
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
