import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_READER_THEME } from '@/hooks/useReaderTheme';
import { ReflowReaderStage } from '../reflowStage';
import { observeAnnotations, readPassage } from '../annotations';
import { bookmarkJumpTarget } from '@/lib/reader-annotations';
import type { Bookmark } from '@/lib/api';
import type { BookManifest, RenderedSection } from '@/lib/types';
import type { ReflowStageCallbacks } from '../reflowStage';

const manifest: BookManifest = {
  book_id: 'sample',
  title: 'Sample EPUB',
  author: '',
  format: 'epub',
  mode: 'reflow',
  total_weight: 2,
  toc: [],
  sections: [0, 1].map((index) => ({
    index,
    id: `chapter-${index}`,
    label: `Chapter ${index + 1}`,
    weight: 1,
    linear: true,
    start_frac: index / 2,
    end_frac: (index + 1) / 2,
  })),
};
const section: RenderedSection = {
  index: 0,
  html: '<p data-zr-block="0">Chapter text</p><img alt="">',
  css: 'p { margin: 0; }',
  block_count: 1,
  char_count: 12,
};
const stylesheet = '.zr-chapter-body { font-size: var(--zr-reader-font-size, 17px); }';

describe('ReflowReaderStage layout', () => {
  const fonts = new EventTarget();
  const originalFonts = Object.getOwnPropertyDescriptor(document, 'fonts');
  const originalResizeObserver = globalThis.ResizeObserver;
  const onRelocate = vi.fn<ReflowStageCallbacks['onRelocate']>();
  let stage: ReflowReaderStage;
  let notifyResize: () => void;
  let width: number;

  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'setTimeout', 'clearTimeout'],
    });
    globalThis.ResizeObserver = class {
      constructor(callback: ResizeObserverCallback) {
        notifyResize = () => callback([], this);
      }

      observe() {}
      unobserve() {}
      disconnect() {}
    };
    Object.defineProperty(document, 'fonts', { configurable: true, value: fonts });
    const container = document.createElement('div');
    stage = new ReflowReaderStage(container, {
      manifest,
      theme: DEFAULT_READER_THEME,
      stylesheet,
      bindReaderDocument: () => undefined,
      getOnImageOpen: () => undefined,
      onInternalLink: vi.fn(),
      onRequestSection: vi.fn(),
      onRelocate,
    });
    width = 720;
    vi.spyOn(stage.host, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(0, 0, width, 800),
    );
    stage.setSection(section);
    onRelocate.mockClear();
  });

  it('restores selected source text after a section change, independently of search and TTS', async () => {
    const html = '<p data-zr-block="0">𠮷<br><i data-zr-tts-ignore="true">注</i>正文</p>' +
      '<p data-zr-block="1">下一段</p>';
    stage.setSection({ ...section, html, block_count: 2 });
    const range = document.createRange();
    range.setStart(stage.chapterBody.firstElementChild!.lastChild!, 1);
    range.setEnd(stage.chapterBody.lastElementChild!.firstChild!, 2);
    const selection = {
      getComposedRanges: () => [range],
    } as unknown as Selection;
    const getSelection = vi.spyOn(document, 'getSelection').mockReturnValue(selection);
    const passage = readPassage(stage.host)!;
    getSelection.mockRestore();
    expect(passage).toEqual({ cfi: 'zr:v1:sec=0&blk=0&off=5&src=1&eblk=1&eoff=2', quote: '文\n下一' });
    const mark: Bookmark = {
      ...passage, id: 'm', book_id: 'sample', user_id: 'reader', percentage: 0,
      mark: 'blue', created_at: '',
    };
    expect(bookmarkJumpTarget(mark)).toBe('zr:v1:sec=0&blk=0&off=5&src=1');
    const original = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects');
    const drawn: string[] = [];
    Object.defineProperty(Range.prototype, 'getClientRects', {
      configurable: true,
      value(this: Range) {
        drawn.push(this.toString());
        return [new DOMRect(10, 20, 50, 20)];
      },
    });
    const cleanup = observeAnnotations(stage.host, [mark]);
    const marks = () => stage.shadow.querySelectorAll('[data-zr-mark="blue"]');
    try {
      vi.advanceTimersToNextFrame();
      expect(drawn).toContain('文');
      expect(drawn).toContain('下一');
      expect(marks()).toHaveLength(2);
      expect(stage.chapterBody.innerHTML).toBe(html);
      stage.scrollToAnchor(range, 'tts', false, false);
      stage.clearHighlight();
      stage.scrollToAnchor(range, 'search', false, false);
      stage.clearHighlight();
      expect(marks()).toHaveLength(2);
      stage.setSection({ ...section, index: 1 });
      await Promise.resolve();
      vi.advanceTimersToNextFrame();
      expect(marks()).toHaveLength(0);
      stage.setSection({ ...section, html, block_count: 2 });
      await Promise.resolve();
      vi.advanceTimersToNextFrame();
      expect(marks()).toHaveLength(2);
    } finally {
      cleanup?.();
      if (original) Object.defineProperty(Range.prototype, 'getClientRects', original);
      else Reflect.deleteProperty(Range.prototype, 'getClientRects');
    }
    expect(marks()).toHaveLength(0);
  });

  afterEach(() => {
    stage?.destroy();
    if (originalFonts) Object.defineProperty(document, 'fonts', originalFonts);
    else Reflect.deleteProperty(document, 'fonts');
    globalThis.ResizeObserver = originalResizeObserver;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('reuses mounted text blocks and replaces the index when the chapter changes', () => {
    const locator = { kind: 'reflow', section: 0, block: 0, offset: 0, endOffset: 7 } as const;
    const query = vi.spyOn(stage.chapterBody, 'querySelector');
    const queryAll = vi.spyOn(stage.chapterBody, 'querySelectorAll');
    expect(stage.resolveLocator(locator)?.toString()).toBe('Chapter');
    expect(stage.resolveLocator({ ...locator, block: 99 })).toBeNull();
    expect(stage.getBookmarkExcerpt()).toBe('Chapter text');
    expect(query).not.toHaveBeenCalled();
    expect(queryAll).not.toHaveBeenCalled();

    stage.setSection({
      ...section,
      index: 1,
      html: '<p data-zr-block="0">Another chapter</p><p data-zr-block="0">Duplicate ID</p>',
      block_count: 2,
    });
    expect(stage.resolveLocator({ ...locator, section: 1 })?.toString()).toBe('Another');
    expect(stage.getBookmarkExcerpt()).toBe('Another chapter');
  });

  it('coalesces resize, fonts and images into one pagination measurement', () => {
    const measure = vi.spyOn(stage.chapterBody, 'scrollWidth', 'get').mockReturnValue(1600);
    notifyResize();
    vi.advanceTimersToNextFrame();
    expect(measure).not.toHaveBeenCalled();

    fonts.dispatchEvent(new Event('loadingdone'));
    stage.chapterBody.querySelector('img')!.dispatchEvent(new Event('load'));
    width = 640;
    notifyResize();
    expect(measure).not.toHaveBeenCalled();
    vi.advanceTimersToNextFrame();

    expect(measure).toHaveBeenCalledTimes(1);
    expect(onRelocate).toHaveBeenCalledTimes(1);
    expect(stage.shadow.getElementById('zr-layout-style')?.textContent)
      .toContain('column-width: 612px');

    const layoutStyle = stage.shadow.getElementById('zr-layout-style')!;
    const observer = new MutationObserver(vi.fn());
    observer.observe(layoutStyle, { childList: true });
    stage.chapterBody.querySelector('img')!.dispatchEvent(new Event('load'));
    vi.advanceTimersToNextFrame();
    expect(measure).toHaveBeenCalledTimes(2);
    expect(observer.takeRecords()).toHaveLength(0);
    observer.disconnect();
  });

  it('updates font size and pagination without replacing the theme stylesheet', () => {
    const measure = vi.spyOn(stage.chapterBody, 'scrollWidth', 'get');
    const themeStyle = stage.shadow.getElementById('zr-theme-style')!;
    const bookStyle = stage.shadow.getElementById('zr-book-style')!;
    const observer = new MutationObserver(vi.fn());
    observer.observe(themeStyle, { childList: true });
    observer.observe(bookStyle, { childList: true });
    observer.observe(stage.chapterBody, { attributes: true, attributeFilter: ['style'] });

    expect(stage.chapterBody.style.getPropertyValue('--zr-reader-font-size')).toBe('17px');
    stage.applyTheme({ ...DEFAULT_READER_THEME, animated: false }, stylesheet);
    expect(measure).not.toHaveBeenCalled();
    fonts.dispatchEvent(new Event('loadingdone'));
    stage.setSection({ ...section, index: 1 });
    vi.advanceTimersToNextFrame();
    expect(measure).toHaveBeenCalledTimes(1);
    expect(observer.takeRecords()).toHaveLength(0);

    fonts.dispatchEvent(new Event('loadingdone'));
    stage.applyTheme(
      { ...DEFAULT_READER_THEME, fontSize: 18 },
      stylesheet,
    );
    expect(measure).toHaveBeenCalledTimes(2);
    expect(stage.chapterBody.style.getPropertyValue('--zr-reader-font-size')).toBe('18px');
    expect(observer.takeRecords().map(({ target }) => target)).toEqual([stage.chapterBody]);
    vi.advanceTimersToNextFrame();
    expect(measure).toHaveBeenCalledTimes(2);

    fonts.dispatchEvent(new Event('loadingdone'));
    stage.destroy();
    vi.advanceTimersToNextFrame();
    expect(measure).toHaveBeenCalledTimes(2);
    observer.disconnect();
  });

  it('keeps two lines in view when turning a screen with large text', () => {
    stage.applyTheme({ ...DEFAULT_READER_THEME, flow: 'scrolled', fontSize: 32, lineHeight: 2 },
      stylesheet, false);
    const scroll = stage.shadow.querySelector<HTMLElement>('.zr-stage')!;
    vi.spyOn(scroll, 'clientHeight', 'get').mockReturnValue(600);
    vi.spyOn(scroll, 'scrollHeight', 'get').mockReturnValue(1800);
    scroll.scrollTop = 100;

    expect(stage.next()).toBe(true);
    expect(scroll.scrollTop).toBe(572);
    expect(stage.prev()).toBe(true);
    expect(scroll.scrollTop).toBe(100);
  });

  it('preserves overlap in a short viewport and reaches both chapter edges', () => {
    stage.applyTheme({ ...DEFAULT_READER_THEME, flow: 'scrolled' }, stylesheet, false);
    const scroll = stage.shadow.querySelector<HTMLElement>('.zr-stage')!;
    vi.spyOn(scroll, 'clientHeight', 'get').mockReturnValue(100);
    vi.spyOn(scroll, 'scrollHeight', 'get').mockReturnValue(300);
    const requestSection = stage['callbacks'].onRequestSection;

    expect(stage.next()).toBe(true);
    expect(scroll.scrollTop).toBe(50);

    scroll.scrollTop = 196;
    expect(stage.next()).toBe(true);
    expect(scroll.scrollTop).toBe(200);
    expect(requestSection).not.toHaveBeenCalled();
    expect(stage.next()).toBe(true);
    expect(requestSection).toHaveBeenLastCalledWith(1);

    stage.setSection({ ...section, index: 1 });
    scroll.scrollTop = 4;
    expect(stage.prev()).toBe(true);
    expect(scroll.scrollTop).toBe(0);
    expect(requestSection).toHaveBeenCalledTimes(1);
    expect(stage.prev()).toBe(true);
    expect(requestSection).toHaveBeenLastCalledWith(0, { atEnd: true });
  });

  it('keeps a partially visible paragraph at its viewport offset on font changes', () => {
    const scrollTheme = { ...DEFAULT_READER_THEME, flow: 'scrolled' as const };
    stage.applyTheme(scrollTheme, stylesheet, false);
    vi.spyOn(stage['nativeScrollTables'], 'hasActiveTables', 'get').mockReturnValue(true);
    onRelocate.mockClear();
    const scrollElement = stage.shadow.querySelector<HTMLElement>('.zr-stage')!;
    const paragraph = stage.chapterBody.querySelector('p')!;
    scrollElement.scrollTop = 500;
    vi.spyOn(paragraph, 'getBoundingClientRect').mockImplementation(() => {
      const enlarged = stage.chapterBody.style.getPropertyValue('--zr-reader-font-size') === '18px';
      return new DOMRect(0, (enlarged ? 630 : 440) - scrollElement.scrollTop, 400, 100);
    });

    stage.applyTheme({ ...scrollTheme, fontSize: 18 }, stylesheet);

    expect(scrollElement.scrollTop).toBe(690);
    expect(paragraph.getBoundingClientRect().top).toBe(-60);
    expect(onRelocate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(80);
    expect(onRelocate).toHaveBeenCalledTimes(1);
  });

  it('updates scroll progress synchronously at the start of a native table chapter', () => {
    const scrollTheme = { ...DEFAULT_READER_THEME, flow: 'scrolled' as const };
    stage.applyTheme(scrollTheme, stylesheet, false);
    vi.spyOn(stage['nativeScrollTables'], 'hasActiveTables', 'get').mockReturnValue(true);
    onRelocate.mockClear();

    stage.applyTheme({ ...scrollTheme, fontSize: 18 }, stylesheet);

    expect(onRelocate).toHaveBeenCalledTimes(1);
    expect(stage.chapterBody.style.getPropertyValue('--zr-reader-font-size')).toBe('18px');
    vi.advanceTimersByTime(80);
    expect(onRelocate).toHaveBeenCalledTimes(1);
  });

  it('coalesces scroll progress reads after font-only changes at the chapter start', () => {
    const scrollTheme = { ...DEFAULT_READER_THEME, flow: 'scrolled' as const };
    stage.applyTheme(scrollTheme, stylesheet, false);
    onRelocate.mockClear();
    const measure = vi.mocked(stage.host.getBoundingClientRect);
    measure.mockClear();
    const scrollElement = stage.shadow.querySelector<HTMLElement>('.zr-stage')!;
    const scrollHeight = vi.spyOn(scrollElement, 'scrollHeight', 'get');

    stage.applyTheme({ ...scrollTheme, fontSize: 18 }, stylesheet);
    stage.applyTheme({ ...scrollTheme, fontSize: 19 }, stylesheet);

    expect(stage.chapterBody.style.getPropertyValue('--zr-reader-font-size')).toBe('19px');
    expect(measure).not.toHaveBeenCalled();
    expect(scrollHeight).not.toHaveBeenCalled();
    expect(onRelocate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(80);
    expect(scrollHeight).toHaveBeenCalledTimes(1);
    expect(onRelocate).toHaveBeenCalledTimes(1);

    stage.applyTheme({ ...scrollTheme, fontSize: 18 }, stylesheet);
    stage.setSection({ ...section, index: 1 });
    expect(onRelocate).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(80);
    expect(onRelocate).toHaveBeenCalledTimes(2);
  });

  it('renders TTS highlights as merged underlines while keeping search highlights as boxes', () => {
    const track = stage.shadow.querySelector<HTMLElement>('.zr-track')!;
    const layer = stage.shadow.querySelector<HTMLElement>('.zr-highlight-layer')!;
    vi.spyOn(track, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 20, 600, 720));

    const range = stage.resolveLocator({
      kind: 'reflow',
      section: 0,
      block: 0,
      offset: 0,
      endOffset: 7,
    })!;
    const rects = [
      // Same visual line with adjacent inline span + lower subscript bottom + bridge rect
      new DOMRect(10, 50, 80, 20),
      new DOMRect(100, 52, 60, 24),
      new DOMRect(88, 54, 14, 16),
      // Separate column on the same y coordinate (gap >= 32px) must NOT merge
      new DOMRect(350, 50, 90, 20),
      // Second line right below line 1
      new DOMRect(10, 78, 120, 20),
      // Empty rect ignored
      new DOMRect(10, 110, 0, 20),
    ] as unknown as DOMRectList;
    const originalGetClientRects = Object.getOwnPropertyDescriptor(
      Range.prototype,
      'getClientRects',
    );
    Object.defineProperty(Range.prototype, 'getClientRects', {
      configurable: true,
      value: () => rects,
    });
    try {
      stage.scrollToAnchor(range, 'tts', false, false);

      expect(layer.querySelectorAll('.zr-highlight-box')).toHaveLength(0);
      const underlines = Array.from(layer.querySelectorAll<HTMLElement>('.zr-highlight-underline'));
      expect(underlines).toHaveLength(3);
      expect(underlines[0].style.left).toBe('0px');
      expect(underlines[0].style.width).toBe('150px');
      expect(underlines[0].style.top).toBe('58px'); // max bottom 76 - trackTop 20 + 2
      expect(underlines[1].style.left).toBe('340px');
      expect(underlines[1].style.width).toBe('90px');
      expect(underlines[1].style.top).toBe('52px');
      expect(underlines[2].style.left).toBe('0px');
      expect(underlines[2].style.width).toBe('120px');
      expect(underlines[2].style.top).toBe('80px');

      stage.scrollToAnchor(range, true, false, false);
      expect(layer.querySelectorAll('.zr-highlight-underline')).toHaveLength(0);
      expect(layer.querySelectorAll('.zr-highlight-box')).toHaveLength(5);

      stage.clearHighlight();
      expect(layer.children).toHaveLength(0);
    } finally {
      if (originalGetClientRects) {
        Object.defineProperty(Range.prototype, 'getClientRects', originalGetClientRects);
      } else {
        Reflect.deleteProperty(Range.prototype, 'getClientRects');
      }
    }
  });

  it('clamps TTS underlines inside paginated frames and updates preset accent tokens', () => {
    const track = stage.shadow.querySelector<HTMLElement>('.zr-track')!;
    const layer = stage.shadow.querySelector<HTMLElement>('.zr-highlight-layer')!;
    vi.spyOn(track, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 600, 728));

    const range = stage.resolveLocator({
      kind: 'reflow',
      section: 0,
      block: 0,
      offset: 0,
      endOffset: 7,
    })!;
    const originalGetClientRects = Object.getOwnPropertyDescriptor(
      Range.prototype,
      'getClientRects',
    );
    Object.defineProperty(Range.prototype, 'getClientRects', {
      configurable: true,
      value: () => [new DOMRect(12, 708, 100, 20)] as unknown as DOMRectList,
    });
    try {
      stage.scrollToAnchor(range, 'tts', false, false);
      const underline = layer.querySelector<HTMLElement>('.zr-highlight-underline')!;
      // contentHeightPx = 800 - 18 - (18 + 36) = 728, clamped to 728 - 2 = 726
      expect(underline.style.top).toBe('726px');

      const lightCss = stage.shadow.getElementById('zr-layout-style')?.textContent ?? '';
      expect(lightCss).toContain('--zr-tts-underline: #4338cad1;');
      expect(lightCss).toContain('@media (prefers-contrast: more)');
      expect(lightCss).toContain('--zr-tts-underline: #3730a3;');

      stage.applyTheme({ ...DEFAULT_READER_THEME, preset: 'dark' }, stylesheet);
      const darkCss = stage.shadow.getElementById('zr-layout-style')?.textContent ?? '';
      expect(darkCss).toContain('--zr-tts-underline: #818cf8e0;');
      expect(darkCss).toContain('--zr-tts-underline: #a5b4fc;');
      expect(layer.querySelectorAll('.zr-highlight-underline')).toHaveLength(1);
    } finally {
      if (originalGetClientRects) {
        Object.defineProperty(Range.prototype, 'getClientRects', originalGetClientRects);
      } else {
        Reflect.deleteProperty(Range.prototype, 'getClientRects');
      }
    }
  });

  it('clears stale section transition and scroll timers across rapid chapter switches', () => {
    const frame = stage.shadow.querySelector<HTMLElement>('.zr-frame')!;
    const scrollEl = stage.shadow.querySelector<HTMLElement>('.zr-stage')!;
    const requestSection = stage['callbacks'].onRequestSection as ReturnType<typeof vi.fn>;

    // Switch to chapter 0 at t=0, then rapidly switch to chapter 1 at t=200ms.
    stage.setSection({ ...section, index: 0 });
    expect(frame.dataset.zrSectionTransition).toBe('enter');
    vi.advanceTimersByTime(200);
    stage.setSection({ ...section, index: 1 });
    expect(frame.dataset.zrSectionTransition).toBe('enter');

    // Old chapter 0's 280ms timer (at t=280ms) must NOT strip chapter 1's transition attribute.
    vi.advanceTimersByTime(100);
    expect(frame.dataset.zrSectionTransition).toBe('enter');

    // Chapter 1's own 280ms timer clears it at t=200+280=480ms.
    vi.advanceTimersByTime(180);
    expect(frame.dataset.zrSectionTransition).toBeUndefined();

    // Rapid boundary turns at chapter edge must NOT double-trigger onRequestSection.
    requestSection.mockClear();
    stage.setSection({ ...section, index: 0 });
    expect(stage.next()).toBe(true);
    expect(stage.next()).toBe(false);
    expect(requestSection).toHaveBeenCalledTimes(1);
    expect(requestSection).toHaveBeenCalledWith(1);

    // Once chapter 1 mounts, pending boundary guard resets and backward boundary works cleanly.
    stage.setSection({ ...section, index: 1 });
    expect(stage.prev()).toBe(true);
    expect(stage.prev()).toBe(false);
    expect(requestSection).toHaveBeenCalledTimes(2);
    expect(requestSection).toHaveBeenLastCalledWith(0, { atEnd: true });

    // Stale scroll relocate timer from old chapter is cancelled on chapter switch and programmatic scrollTop.
    stage.applyTheme({ ...DEFAULT_READER_THEME, flow: 'scrolled' }, stylesheet, false);
    onRelocate.mockClear();
    scrollEl.scrollTop = 120;
    scrollEl.dispatchEvent(new Event('scroll'));
    // Switch chapter before 80ms scroll debounce fires.
    stage.setSection({ ...section, index: 0 });
    expect(onRelocate).toHaveBeenCalledTimes(1);
    // Programmatic scroll event echoing setSection's scrollTop=0 must not trigger a duplicate relocate.
    scrollEl.dispatchEvent(new Event('scroll'));
    vi.advanceTimersByTime(100);
    expect(onRelocate).toHaveBeenCalledTimes(1);
  });

  it('suppresses section enter animations and page transform transitions under prefers-reduced-motion or animated=false', () => {
    const listeners = new Set<(event: MediaQueryListEvent) => void>();
    let reduced = true;
    const addEventListener = vi.fn((_type: string, cb: (event: MediaQueryListEvent) => void) => {
      listeners.add(cb);
    });
    const removeEventListener = vi.fn((_type: string, cb: (event: MediaQueryListEvent) => void) => {
      listeners.delete(cb);
    });
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn((query: string) => ({
        matches: query.includes('prefers-reduced-motion') ? reduced : false,
        media: query,
        addEventListener,
        removeEventListener,
      })),
    });

    const container = document.createElement('div');
    let reducedStage: ReflowReaderStage | undefined;
    try {
      // 1. Starts with prefers-reduced-motion: reduce
      reducedStage = new ReflowReaderStage(container, {
        manifest,
        theme: { ...DEFAULT_READER_THEME, animated: true },
        stylesheet,
        bindReaderDocument: () => undefined,
        getOnImageOpen: () => undefined,
        onInternalLink: vi.fn(),
        onRequestSection: vi.fn(),
        onRelocate: vi.fn(),
      });
      vi.spyOn(reducedStage.host, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 720, 800));
      vi.spyOn(reducedStage.chapterBody, 'scrollWidth', 'get').mockReturnValue(2200);
      const frame = reducedStage.shadow.querySelector<HTMLElement>('.zr-frame')!;
      const track = reducedStage.shadow.querySelector<HTMLElement>('.zr-track')!;

      reducedStage.setSection(section);
      expect(frame.dataset.zrSectionTransition).toBeUndefined();
      expect(reducedStage.next()).toBe(true);
      expect(track.style.transition).toBe('none');

      // 2. Toggling reduced motion off enables animations; toggling back on clears active transitions immediately.
      reduced = false;
      for (const listener of listeners) {
        listener({ matches: false } as MediaQueryListEvent);
      }
      reducedStage.setSection({ ...section, index: 1 });
      expect(frame.dataset.zrSectionTransition).toBe('enter');
      expect(reducedStage.next()).toBe(true);
      expect(track.style.transition).toContain('transform 200ms');

      reduced = true;
      for (const listener of listeners) {
        listener({ matches: true } as MediaQueryListEvent);
      }
      expect(frame.dataset.zrSectionTransition).toBeUndefined();
      expect(track.style.transition).toBe('none');

      // 3. theme.animated = false also suppresses section transition and page transform transitions.
      reduced = false;
      for (const listener of listeners) {
        listener({ matches: false } as MediaQueryListEvent);
      }
      reducedStage.applyTheme({ ...DEFAULT_READER_THEME, animated: false }, stylesheet);
      reducedStage.setSection(section);
      expect(frame.dataset.zrSectionTransition).toBeUndefined();
      expect(reducedStage.next()).toBe(true);
      expect(track.style.transition).toBe('none');

      reducedStage.destroy();
      reducedStage = undefined;
      expect(removeEventListener).toHaveBeenCalledTimes(1);
      expect(listeners.size).toBe(0);
    } finally {
      reducedStage?.destroy();
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        value: originalMatchMedia,
      });
    }
  });

  it('deduplicates unchanged onRelocate emissions, coalesces scroll events, and avoids double bodyRect reads on page turns', () => {
    const twoPageSection: RenderedSection = {
      ...section,
      html: '<p data-zr-block="0">Page one text</p><p data-zr-block="1">Page two text</p><img alt="">',
      block_count: 2,
    };
    const frame = stage.shadow.querySelector<HTMLElement>('.zr-frame')!;
    vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 680, 728));
    vi.spyOn(stage.chapterBody, 'scrollWidth', 'get').mockReturnValue(2200);
    stage.setSection(twoPageSection);
    expect(stage.pageCount).toBeGreaterThan(1);

    const stride = stage['stridePx'];
    const [p0, p1] = Array.from(stage.chapterBody.querySelectorAll<HTMLElement>('[data-zr-block]'));
    vi.spyOn(p0, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 600, 24));
    vi.spyOn(p1, 'getBoundingClientRect').mockReturnValue(new DOMRect(stride, 0, 600, 24));
    onRelocate.mockClear();

    const bodyRectSpy = vi.spyOn(stage.chapterBody, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(0, 0, 680, 728));

    // Real page turn emits synchronously once and reads chapterBody rect only once.
    expect(stage.next()).toBe(true);
    expect(onRelocate).toHaveBeenCalledTimes(1);
    expect(onRelocate).toHaveBeenLastCalledWith(
      expect.objectContaining({ page: 2, pages: stage.pageCount, blockIndex: 1 }),
    );
    expect(bodyRectSpy).toHaveBeenCalledTimes(1);

    // Media load relayout with unchanged geometry suppresses duplicate onRelocate.
    stage.chapterBody.querySelector('img')!.dispatchEvent(new Event('load'));
    vi.advanceTimersToNextFrame();
    expect(onRelocate).toHaveBeenCalledTimes(1);

    // Real backward page turn emits synchronously again.
    expect(stage.prev()).toBe(true);
    expect(onRelocate).toHaveBeenCalledTimes(2);
    expect(onRelocate).toHaveBeenLastCalledWith(
      expect.objectContaining({ page: 1, pages: stage.pageCount, blockIndex: 0 }),
    );

    // High-frequency scroll events coalesce via rAF + trailing settle and deduplicate unchanged position.
    const scrollTheme = { ...DEFAULT_READER_THEME, flow: 'scrolled' as const };
    stage.applyTheme(scrollTheme, stylesheet, false);
    const scrollEl = stage.shadow.querySelector<HTMLElement>('.zr-stage')!;
    vi.spyOn(scrollEl, 'clientHeight', 'get').mockReturnValue(600);
    vi.spyOn(scrollEl, 'scrollHeight', 'get').mockReturnValue(2400);
    onRelocate.mockClear();

    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    for (let i = 1; i <= 6; i += 1) {
      scrollEl.scrollTop = i * 40;
      scrollEl.dispatchEvent(new Event('scroll'));
    }
    // Coalesced inside the pending animation frame without creating a timer per scroll event.
    expect(setTimeoutSpy).not.toHaveBeenCalled();
    vi.advanceTimersToNextFrame();
    expect(setTimeoutSpy).toHaveBeenCalledTimes(1);
    expect(onRelocate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(80);
    expect(onRelocate).toHaveBeenCalledTimes(1);

    // Another scroll event settling at the exact same position is suppressed.
    scrollEl.dispatchEvent(new Event('scroll'));
    vi.advanceTimersToNextFrame();
    vi.advanceTimersByTime(80);
    expect(onRelocate).toHaveBeenCalledTimes(1);
  });

  it('preserves anchor on font-size change in a 600-block scrolled chapter right after an unsettled scroll', () => {
    const count = 600;
    const longHtml = Array.from({ length: count }, (_, index) =>
      `<p data-zr-block="${index}">第 ${index} 段正文内容</p>`).join('');
    const scrollTheme = { ...DEFAULT_READER_THEME, flow: 'scrolled' as const };
    stage.applyTheme(scrollTheme, stylesheet, false);
    stage.setSection({ ...section, html: longHtml, block_count: count, char_count: count * 10 });

    const scrollEl = stage.shadow.querySelector<HTMLElement>('.zr-stage')!;
    const blockHeight = () =>
      stage.chapterBody.style.getPropertyValue('--zr-reader-font-size') === '24px' ? 60 : 40;
    vi.spyOn(scrollEl, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 720, 600));
    vi.spyOn(scrollEl, 'clientHeight', 'get').mockReturnValue(600);
    vi.spyOn(scrollEl, 'scrollHeight', 'get').mockImplementation(() => count * blockHeight());

    const paragraphs = Array.from(stage.chapterBody.querySelectorAll<HTMLElement>('[data-zr-block]'));
    for (let i = 0; i < paragraphs.length; i += 1) {
      vi.spyOn(paragraphs[i], 'getBoundingClientRect').mockImplementation(() => {
        const h = blockHeight();
        return new DOMRect(0, i * h - scrollEl.scrollTop, 680, h);
      });
    }

    onRelocate.mockClear();
    const querySpy = vi.spyOn(stage.chapterBody, 'querySelector');

    // User scrolls down to paragraph 320 (top = 4px; paragraph 319 bottom = 4px <= 8px threshold)
    // and changes font size before scroll settles.
    scrollEl.scrollTop = 320 * 40 - 4;
    scrollEl.dispatchEvent(new Event('scroll'));

    stage.applyTheme({ ...scrollTheme, fontSize: 24 }, stylesheet);

    expect(querySpy).not.toHaveBeenCalled();
    expect(scrollEl.scrollTop).toBe(320 * 60 - 4);
    expect(paragraphs[320].getBoundingClientRect().top).toBe(4);
    vi.advanceTimersByTime(80);
    expect(onRelocate).toHaveBeenCalledTimes(1);
    expect(onRelocate).toHaveBeenLastCalledWith(expect.objectContaining({ blockIndex: 320 }));

    // A subsequent font-size change after settling reuses O(1) blocksByID lookup without querySelector.
    onRelocate.mockClear();
    stage.applyTheme({ ...scrollTheme, fontSize: 17 }, stylesheet);
    expect(querySpy).not.toHaveBeenCalled();
    expect(scrollEl.scrollTop).toBe(320 * 40 - 4);
    expect(paragraphs[320].getBoundingClientRect().top).toBe(4);
    vi.advanceTimersByTime(80);
    expect(onRelocate).toHaveBeenCalledTimes(1);
    expect(onRelocate).toHaveBeenLastCalledWith(expect.objectContaining({ blockIndex: 320 }));
  });

  it('preserves exact text range anchor across font-size changes in a 600-block paginated chapter without double relayout', () => {
    const count = 600;
    const longHtml = Array.from({ length: count }, (_, index) =>
      `<p data-zr-block="${index}">第 ${index} 段用于分页锚点恢复测试的正文内容。</p>`).join('');
    const frame = stage.shadow.querySelector<HTMLElement>('.zr-frame')!;
    const stride = () => stage['stridePx'];
    const gap = () => stage['stridePx'] - stage['contentWidthPx'];
    const blocksPerPage = () =>
      stage.chapterBody.style.getPropertyValue('--zr-reader-font-size') === '24px' ? 40 : 60;
    const totalPages = () => Math.ceil(count / blocksPerPage());

    vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 680, 728));
    vi.spyOn(stage.chapterBody, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 680, 728));
    const scrollWidthSpy = vi.spyOn(stage.chapterBody, 'scrollWidth', 'get')
      .mockImplementation(() => totalPages() * stride() - gap());

    stage.setSection({ ...section, html: longHtml, block_count: count, char_count: count * 20 });

    const paragraphs = Array.from(stage.chapterBody.querySelectorAll<HTMLElement>('[data-zr-block]'));
    for (let i = 0; i < paragraphs.length; i += 1) {
      vi.spyOn(paragraphs[i], 'getBoundingClientRect').mockImplementation(() => {
        const page = Math.floor(i / blocksPerPage());
        return new DOMRect(page * stride(), (i % blocksPerPage()) * 12, 600, 12);
      });
    }

    const originalGetClientRects = Object.getOwnPropertyDescriptor(
      Range.prototype,
      'getClientRects',
    );
    Object.defineProperty(Range.prototype, 'getClientRects', {
      configurable: true,
      value(this: Range) {
        if (this.collapsed) return [] as unknown as DOMRectList;
        const container = this.startContainer.nodeType === Node.ELEMENT_NODE
          ? (this.startContainer as Element)
          : this.startContainer.parentElement;
        const blockEl = container?.closest('[data-zr-block]');
        if (!blockEl) return [] as unknown as DOMRectList;
        const idx = Number(blockEl.getAttribute('data-zr-block'));
        const page = Math.floor(idx / blocksPerPage());
        return [new DOMRect(page * stride() + 12, 40, 16, 16)] as unknown as DOMRectList;
      },
    });

    try {
      // Jump to an exact text range inside block 200 (page 4 of 10 at 17px).
      const targetRange = stage.resolveLocator({
        kind: 'reflow',
        section: 0,
        block: 200,
        offset: 6,
        endOffset: 10,
      })!;
      stage.scrollToAnchor(targetRange, false, false, true);
      expect(stage.currentPage).toBe(4);
      expect(stage.pageCount).toBe(10);

      onRelocate.mockClear();
      scrollWidthSpy.mockClear();

      // Increasing font size to 24px moves block 200 from page 4 (index 3) to page 6 (index 5 of 15).
      stage.applyTheme({ ...DEFAULT_READER_THEME, fontSize: 24 }, stylesheet);

      expect(stage.pageCount).toBe(15);
      expect(stage.currentPage).toBe(6);
      expect(onRelocate).toHaveBeenCalledTimes(1);
      expect(onRelocate).toHaveBeenLastCalledWith(
        expect.objectContaining({ page: 6, pages: 15, blockIndex: 200 }),
      );
      expect(scrollWidthSpy).toHaveBeenCalledTimes(1);

      // No redundant double relayout on the next frame.
      vi.advanceTimersToNextFrame();
      expect(scrollWidthSpy).toHaveBeenCalledTimes(1);
    } finally {
      if (originalGetClientRects) {
        Object.defineProperty(Range.prototype, 'getClientRects', originalGetClientRects);
      } else {
        Reflect.deleteProperty(Range.prototype, 'getClientRects');
      }
    }
  });
});
