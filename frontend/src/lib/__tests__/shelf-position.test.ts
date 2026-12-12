import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setAccessGeneration } from '@/lib/library-access';
import { readShelfPosition, rememberShelfPosition } from '@/lib/shelf-position';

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
