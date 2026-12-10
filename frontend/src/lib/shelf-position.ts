import { getAccessGeneration } from '@/lib/library-access';

export interface ShelfAnchor {
  id: string;
  index: number;
  top: number;
  end: number;
}

// Keep only the visible position on this history entry, never a copy of the book list.
export function rememberShelfPosition(openedId: string, recentReadOrder: boolean) {
  let anchor: ShelfAnchor | null = null;
  let end = 0;
  if (window.scrollY > 0) {
    for (const item of document.querySelectorAll<HTMLElement>('[data-shelf-item]')) {
      const rect = item.getBoundingClientRect();
      if (rect.bottom <= 0 || rect.top >= window.innerHeight) continue;
      const id = item.dataset.shelfItem!;
      const index = Number(item.dataset.shelfIndex);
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
  const entry = history.state?.zrShelfPosition;
  return entry && entry.search === location.search && entry.generation === getAccessGeneration()
    ? entry.anchor : null;
}
