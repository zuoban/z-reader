import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_READER_THEME } from '@/hooks/useReaderTheme';
import { ReflowReaderStage } from '../reflowStage';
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
});
