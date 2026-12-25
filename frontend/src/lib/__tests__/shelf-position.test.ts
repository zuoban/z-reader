import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setAccessGeneration } from '@/lib/library-access';
import { readShelfPosition, rememberShelfPosition, takeShelfSnapshot } from '@/lib/shelf-position';

describe('shelf position', () => {
  const anchor = { id: 'book', index: 4, top: -15, end: 6 };

  beforeEach(() => {
    localStorage.clear();
    history.replaceState({ other: 'keep' }, '', '/shelf?q=test');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.querySelectorAll('[data-shelf-item]').forEach(item => item.remove());
    history.replaceState(null, '', '/');
  });

  it('skips bad cards, preserves history and uses a neighbour for recent reads', () => {
    vi.stubGlobal('scrollY', 100);
    for (const [id, index] of [['', '1'], ['invalid', ''], ['book', '4'], ['other', '5'],
      ['invalid', 'bad'], ['invalid', '-1'], ['invalid', '7.5']]) {
      const card = document.createElement('div');
      card.dataset.shelfItem = id;
      card.dataset.shelfIndex = index;
      card.getBoundingClientRect = () => new DOMRect(0, -15, 50, 50);
      document.body.append(card);
    }
    rememberShelfPosition('book', false);
    expect(readShelfPosition()).toEqual(anchor);
    expect(history.state.other).toBe('keep');
    rememberShelfPosition('book', true);
    expect(readShelfPosition()).toEqual({ ...anchor, id: 'other', index: 5 });
    history.replaceState(history.state, '', '/shelf?q=changed');
    expect(readShelfPosition()).toBeNull();
    history.replaceState(history.state, '', '/shelf?q=test');
    setAccessGeneration('new');
    expect(readShelfPosition()).toBeNull();
  });

  it('consumes only a live checkpoint for the same access, query and book', () => {
    vi.stubGlobal('scrollY', 100);
    const card = document.createElement('div');
    card.dataset.shelfItem = '90';
    card.dataset.shelfIndex = '90';
    card.getBoundingClientRect = () => new DOMRect(0, 100, 50, 50);
    document.body.append(card);
    const books = Array.from({ length: 100 }, (_, i) => ({
      id: String(i), title: 'Private title', user_id: 'u', author: 'a', format: 'epub',
      filename: 'file.epub', created_at: '', size: 10,
    }));
    const save = () => {
      rememberShelfPosition('90', false, {
        query: 'title', books, cursors: new Map([['49', 'opaque']]),
      });
      return readShelfPosition();
    };
    const position = save();
    expect(JSON.stringify(history.state)).not.toContain('Private title');
    expect(takeShelfSnapshot('title', position)).toMatchObject({ start: 50, cursor: 'opaque' });
    expect(takeShelfSnapshot('title', position)).toBeUndefined();
    expect(takeShelfSnapshot('author', save())).toBeUndefined();
    save();
    setAccessGeneration('new');
    expect(takeShelfSnapshot('title', position)).toBeUndefined();
    save();
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60 * 60_000);
    expect(takeShelfSnapshot('title', position)).toBeUndefined();
    books.length = 100_000;
    expect(takeShelfSnapshot('title', save())).toBeUndefined();
  });

  it('ignores malformed offsets and index ranges instead of requesting pages', () => {
    for (const patch of [
      { id: ' ' }, { id: 1 }, { top: Infinity }, { index: -1 }, { index: 0.1 },
      { end: 4 }, { end: '5' }, { end: Number.MAX_SAFE_INTEGER }, { end: NaN },
    ]) {
      history.replaceState({ zrShelfPosition: {
        anchor: { ...anchor, ...patch }, search: location.search, generation: null,
      } }, '');
      expect(readShelfPosition()).toBeNull();
    }
  });

  it('keeps navigation usable when history storage is unavailable', () => {
    vi.spyOn(history, 'state', 'get').mockImplementation(() => { throw new Error(); });
    expect(readShelfPosition()).toBeNull();
    expect(() => rememberShelfPosition('book', false)).not.toThrow();
  });
});
