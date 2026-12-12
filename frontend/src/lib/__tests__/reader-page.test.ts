import { describe, expect, it } from 'vitest';
import {
  BOOKMARK_EXCERPT_MAX_LENGTH,
  clamp,
  getBookmarkExcerpt,
  getNextImageZoomScale,
  getZoomedState,
  normalizeBookmarkExcerpt,
} from '@/lib/reader-page';
import type { ReaderViewHandle } from '@/lib/types';

describe('reader-page helpers', () => {
  it('skips blank excerpts and never copies unrelated application text', () => {
    const root = document.createElement('main');
    const outside = document.createElement('aside');
    outside.textContent = 'private shelf';
    document.body.append(outside);
    try {
      const view = {
        getBookmarkExcerpt: () => '   ',
        lastLocation: { excerpt: '\t' },
        renderer: { getContents: () => [{ doc: document, root, index: 0 }] },
      } as unknown as ReaderViewHandle;
      expect(getBookmarkExcerpt(view)).toBe('');
      root.innerHTML = '<p data-zr-block="0">chapter text</p>';
      expect(getBookmarkExcerpt(view)).toBe('chapter text');
    } finally {
      outside.remove();
    }
  });

  it('does not split a surrogate pair at the excerpt limit', () => {
    const prefix = '字'.repeat(BOOKMARK_EXCERPT_MAX_LENGTH - 1);
    expect(normalizeBookmarkExcerpt(prefix + '📕')).toBe(`${prefix}…`);
  });

  it('clamps values into range', () => {
    expect(clamp(5, 0, 10)).toBe(5);
    expect(clamp(-1, 0, 10)).toBe(0);
    expect(clamp(99, 0, 10)).toBe(10);
  });

  it('extracts bookmark excerpts from ReaderViewHandle fallbacks', () => {
    expect(getBookmarkExcerpt(null)).toBe('');
    expect(
      getBookmarkExcerpt({
        mode: 'reflow',
        lastLocation: { excerpt: '  第一段   摘要  ' },
      } as ReaderViewHandle),
    ).toBe('第一段 摘要');
    expect(
      getBookmarkExcerpt({
        mode: 'paged',
        getBookmarkExcerpt: () => '  PDF   第 1 页  ',
      } as ReaderViewHandle),
    ).toBe('PDF 第 1 页');

    const p = document.createElement('p');
    p.textContent = 'Range text excerpt';
    document.body.appendChild(p);
    const range = document.createRange();
    range.selectNodeContents(p);
    expect(
      getBookmarkExcerpt({
        mode: 'reflow',
        lastLocation: { range },
      } as ReaderViewHandle),
    ).toBe('Range text excerpt');
    p.remove();
  });

  it('normalizes bookmark excerpts and trims long text', () => {
    expect(normalizeBookmarkExcerpt('  hello   world  ')).toBe('hello world');
    const long = '字'.repeat(BOOKMARK_EXCERPT_MAX_LENGTH + 10);
    const excerpt = normalizeBookmarkExcerpt(long);
    expect(excerpt.endsWith('…')).toBe(true);
    expect(excerpt.length).toBe(BOOKMARK_EXCERPT_MAX_LENGTH + 1);
  });

  it('scales zoom around the focus point and recenters at 1x', () => {
    // jsdom: window.innerWidth/Height default 1024x768 → center 512,384
    const next = getZoomedState({ scale: 1, x: 0, y: 0 }, 2, 512, 384);
    expect(next.scale).toBe(2);
    expect(next.x).toBe(0);
    expect(next.y).toBe(0);

    const recentered = getZoomedState({ scale: 2, x: 120, y: -80 }, 0.8, 200, 150);
    expect(recentered).toEqual({ scale: 1, x: 0, y: 0 });
  });

  it('steps image zoom scales cleanly across bounds', () => {
    expect(getNextImageZoomScale(1, 1)).toBe(1.5);
    expect(getNextImageZoomScale(1.5, 1)).toBe(2);
    expect(getNextImageZoomScale(2.5, 1)).toBe(3);
    expect(getNextImageZoomScale(5, 1)).toBe(5);
    expect(getNextImageZoomScale(2.5, -1)).toBe(2);
    expect(getNextImageZoomScale(1.5, -1)).toBe(1);
    expect(getNextImageZoomScale(1, -1)).toBe(1);
  });
});
