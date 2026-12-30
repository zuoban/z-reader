import { expect, it, vi } from 'vitest';
import { DEFAULT_READER_THEME } from '@/hooks/useReaderTheme';
import { parseReaderLocator, type ParsedPagedLocator } from '@/lib/reader-locator';
import { PagedPDFStage } from '../pagedStage';
import { observeAnnotations, readPassage } from '../annotations';
import type { BookManifest, RenderedPDFPageText } from '@/lib/types';

const manifest: BookManifest = {
  book_id: 'sample',
  content_hash: 'hash',
  title: 'Sample PDF',
  author: '',
  format: 'pdf',
  mode: 'paged',
  dir: 'ltr',
  total_weight: 2,
  toc: [],
  sections: [0, 1].map((index) => ({
    index,
    id: `page-${index}`,
    label: `Page ${index + 1}`,
    weight: 1,
    linear: true,
    start_frac: index / 2,
    end_frac: (index + 1) / 2,
  })),
};

it('keeps the last loaded PDF position when the next page fails and reports it after retry', () => {
  const container = document.createElement('div');
  const onRelocate = vi.fn();
  const stage = new PagedPDFStage(container, {
    bookId: manifest.book_id,
    manifest,
    theme: { ...DEFAULT_READER_THEME, flow: 'paginated' },
    bindReaderDocument: () => undefined,
    fetchPageText: async () => null,
    onRelocate,
  });

  try {
    stage.goToPage(0);
    container.querySelector('img')!.dispatchEvent(new Event('load'));
    expect(onRelocate).toHaveBeenLastCalledWith(expect.objectContaining({ pageIndex: 0 }));

    stage.goToPage(1);
    const pageImage = container.querySelector('img')!;
    pageImage.dispatchEvent(new Event('error'));
    expect(onRelocate).toHaveBeenCalledTimes(1);
    const retry = container.querySelector<HTMLButtonElement>('.zr-pdf-retry')!;
    expect(retry.textContent).toContain('第 2 页加载失败');

    retry.click();
    expect(container.querySelector('.zr-pdf-retry')).toBeNull();
    expect(pageImage.getAttribute('src')).toContain('/pages/1/image');
    pageImage.dispatchEvent(new Event('load'));
    expect(onRelocate).toHaveBeenLastCalledWith(expect.objectContaining({ pageIndex: 1 }));
  } finally {
    stage.destroy();
  }
});

it('turns by viewport in scroll mode, including inside tall PDF pages', () => {
  const container = document.createElement('div');
  const stage = new PagedPDFStage(container, {
    bookId: manifest.book_id,
    manifest,
    theme: { ...DEFAULT_READER_THEME, flow: 'scrolled' },
    bindReaderDocument: () => undefined,
    fetchPageText: async () => null,
    onRelocate: vi.fn(),
  });

  try {
    stage.goToPage(0);
    const scroll = container.querySelector<HTMLElement>('.zr-pdf-scroll')!;
    vi.spyOn(scroll, 'clientHeight', 'get').mockReturnValue(600);
    vi.spyOn(scroll, 'scrollHeight', 'get').mockReturnValue(2400);
    const jump = vi.spyOn(stage, 'goToPage');

    expect(stage.prev()).toBe(false);
    expect(stage.next()).toBe(true);
    expect(scroll.scrollTop).toBe(536);
    expect(stage.next()).toBe(true);
    expect(scroll.scrollTop).toBe(1072);
    expect(stage.prev()).toBe(true);
    expect(scroll.scrollTop).toBe(536);

    scroll.scrollTop = 1796;
    expect(stage.next()).toBe(true);
    expect(scroll.scrollTop).toBe(1800);
    expect(stage.next()).toBe(false);
    expect(jump).not.toHaveBeenCalled();
  } finally {
    stage.destroy();
  }
});

it.each([500, 1000, 3000])('windows %i mixed pages through seeks, zoom and resize', (count) => {
  vi.useFakeTimers();
  vi.stubGlobal('innerWidth', 612);
  const sections = Array.from({ length: count }, (_, index) => ({
    ...manifest.sections[0], index, width: 612, height: 600 + (index % 3) * 100,
  }));
  const format = count === 1000 ? 'cbz' : 'pdf';
  const onRelocate = vi.fn();
  const fetchPageText = vi.fn(async () => null);
  const stage = new PagedPDFStage(document.createElement('div'), {
    bookId: manifest.book_id, manifest: { ...manifest, format, sections },
    theme: { ...DEFAULT_READER_THEME, flow: 'scrolled' },
    bindReaderDocument: () => undefined, fetchPageText, onRelocate,
  });
  const scroll = stage.host.querySelector<HTMLElement>('.zr-pdf-scroll')!;
  const offset = (index: number, width: number) => sections.slice(0, index)
    .reduce((y, page) => y + page.height * width / 612 + 16, 0);
  vi.spyOn(scroll, 'clientHeight', 'get').mockReturnValue(600);
  vi.spyOn(scroll, 'scrollHeight', 'get').mockReturnValue(offset(count, 612) - 16);
  try {
    stage.goToPage(0);
    const first = scroll.querySelector('img')!;
    for (const index of [count - 1, 0, count - 30]) {
      scroll.scrollTop = index === 0 ? 0 : offset(index, 612) + 60;
      scroll.dispatchEvent(new Event('scroll'));
      vi.advanceTimersByTime(20);
      expect(stage.pageIndex).toBe(index);
      expect(scroll.querySelectorAll('[data-page-index]').length).toBeLessThanOrEqual(4);
      expect(scroll.querySelectorAll('img[src]').length).toBeLessThanOrEqual(2);
      const image = scroll.querySelector(`[data-page-index="${index}"] img`)!;
      expect(image.getAttribute('src')).toContain(`/pages/${index}/image`);
      image.dispatchEvent(new Event('load'));
      expect(onRelocate).toHaveBeenLastCalledWith(expect.objectContaining({ pageIndex: index }));
    }
    expect(first.hasAttribute('src')).toBe(false);
    const index = count - 30;
    stage.host.querySelector<HTMLButtonElement>('[aria-label="放大页面"]')!.click();
    expect(scroll.scrollTop).toBeCloseTo(offset(index, 765) + 75);
    vi.spyOn(scroll, 'clientWidth', 'get').mockReturnValue(408);
    window.dispatchEvent(new Event('resize'));
    vi.advanceTimersByTime(20);
    expect(scroll.scrollTop).toBeCloseTo(offset(index, 510) + 50);
    stage.goToPage(300);
    expect(scroll.scrollTop).toBeCloseTo(offset(300, 510));
    if (format === 'cbz') expect(fetchPageText).not.toHaveBeenCalled();
  } finally {
    stage.destroy();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it('sizes each PDF raster for its own display width and cancels speculative work on jumps', async () => {
  vi.stubGlobal('innerWidth', 1200);
  vi.stubGlobal('devicePixelRatio', 1.5);
  vi.stubGlobal('navigator', { deviceMemory: 2 });
  const sections = [612, 900, 612].map((width, index) => ({
    ...manifest.sections[0], width, height: width, index,
  }));
  const stage = new PagedPDFStage(document.createElement('div'), {
    bookId: manifest.book_id, manifest: { ...manifest, sections },
    theme: { ...DEFAULT_READER_THEME, flow: 'scrolled' },
    bindReaderDocument: () => undefined, fetchPageText: async () => null, onRelocate: vi.fn(),
  });
  const scroll = stage.host.querySelector<HTMLElement>('.zr-pdf-scroll')!;
  try {
    stage.goToPage(0);
    expect(scroll.querySelectorAll('img[src]')).toHaveLength(1);
    const first = scroll.querySelector('img')!;
    expect(first.getAttribute('src')).toContain('w=1200');
    first.dispatchEvent(new Event('load'));
    expect(scroll.querySelector('[data-page-index="1"] img')?.getAttribute('src')).toContain('w=2000');
    const controller = new AbortController();
    const jump = stage.goToReadyPage(2, null, controller.signal);
    expect(scroll.querySelector('[data-page-index="1"] img')?.hasAttribute('src')).toBe(false);
    controller.abort();
    await expect(jump).rejects.toMatchObject({ name: 'AbortError' });
    expect(stage.pageIndex).toBe(0);
    expect(scroll.querySelector('[data-page-index="1"] img')?.getAttribute('src')).toContain('w=2000');
  } finally {
    stage.destroy();
    vi.unstubAllGlobals();
  }
});

it('skips speculative original comic pages when decoding them would exceed the budget', () => {
  const sections = manifest.sections.map(section => ({ ...section, width: 4000, height: 6000 }));
  const stage = new PagedPDFStage(document.createElement('div'), {
    bookId: manifest.book_id, manifest: { ...manifest, format: 'cbz', sections },
    theme: { ...DEFAULT_READER_THEME, flow: 'scrolled' },
    bindReaderDocument: () => undefined, fetchPageText: async () => null, onRelocate: vi.fn(),
  });
  try {
    stage.goToPage(0);
    expect(stage.host.querySelectorAll('img')).toHaveLength(1);
    stage.goToPage(1);
    expect(stage.host.querySelector('img')?.alt).toBe('第 2 页');
    expect(stage.host.querySelectorAll('img')).toHaveLength(1);
  } finally {
    stage.destroy();
  }
});

it('repaints partial PDF spans across text mode and page remounts without changing source text', async () => {
  const stage = new PagedPDFStage(document.createElement('div'), {
    bookId: manifest.book_id,
    manifest,
    theme: { ...DEFAULT_READER_THEME, flow: 'paginated' },
    bindReaderDocument: () => undefined,
    fetchPageText: async (page) => ({
      page, width: 612, height: 792,
      spans: ['First line', 'continues here.'].map((text, index) => ({
        text, index, left: 0, top: index / 4, width: 0.9, height: 0.1,
      })),
    }),
    onRelocate: vi.fn(),
  });
  const original = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects');
  const bounds = Object.getOwnPropertyDescriptor(Range.prototype, 'getBoundingClientRect');
  Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
    configurable: true, value: () => new DOMRect(0, 20, 100, 20),
  });
  const drawn: string[] = [];
  Object.defineProperty(Range.prototype, 'getClientRects', {
    configurable: true,
    value(this: Range) {
      drawn.push(this.toString());
      return [new DOMRect(10, 20, 50, 20)];
    },
  });
  let cleanup: (() => void) | undefined;
  try {
    stage.goToPage(0);
    await vi.waitFor(() => expect(stage.host.querySelectorAll('.zr-pdf-text-span')).toHaveLength(2));
    const [first, last] = stage.host.querySelectorAll('.zr-pdf-text-span');
    vi.spyOn(first, 'getBoundingClientRect').mockReturnValue(new DOMRect(30, 40, 200, 30));
    vi.spyOn(last, 'getBoundingClientRect').mockReturnValue(new DOMRect(30, 80, 120, 30));
    const range = document.createRange();
    range.setStart(first.firstChild!, 6);
    range.setEnd(last.firstChild!, 9);
    const passage = readPassage(stage.host, range)!;
    expect(passage.quote).toBe('line continues');
    expect(passage.cfi).toBe('zr:v1:page=0&blk=0&off=6&eblk=1&eoff=9');
    cleanup = observeAnnotations(stage.host, [{
      ...passage, id: 'm', book_id: 'sample', user_id: 'reader', percentage: 0,
      mark: 'underline', created_at: '',
    }]);
    const marks = () => stage.host.querySelectorAll('[data-zr-mark="underline"]');
    await vi.waitFor(() => expect(marks()).toHaveLength(2));
    expect(drawn).toContain('line');
    expect(drawn).toContain('continues');
    expect(marks()[0]).toHaveStyle({ left: '50px', width: '100px', top: '68px' });
    expect(marks()[1]).toHaveStyle({ left: '42px', width: '60px', top: '108px' });
    // Text mode also paints the space inserted between the two source spans.
    drawn.length = 0;
    stage.host.querySelector<HTMLButtonElement>('.zr-pdf-text-mode')!.click();
    await vi.waitFor(() => expect(drawn.join('')).toBe(passage.quote));
    expect(stage.host.querySelector('.zr-pdf-reflow-text')?.textContent).toBe('First line continues here.');
    stage.goToPage(1);
    await vi.waitFor(() => expect(marks()).toHaveLength(0));
    drawn.length = 0;
    stage.goToPage(0);
    await vi.waitFor(() => expect(drawn.join('')).toBe(passage.quote));
  } finally {
    cleanup?.();
    stage.destroy();
    if (original) Object.defineProperty(Range.prototype, 'getClientRects', original);
    else Reflect.deleteProperty(Range.prototype, 'getClientRects');
    if (bounds) Object.defineProperty(Range.prototype, 'getBoundingClientRect', bounds);
    else Reflect.deleteProperty(Range.prototype, 'getBoundingClientRect');
  }
});

it('keeps PDF page and span locators across text mode and falls back on a scan', async () => {
  const container = document.createElement('div');
  const pageText = {
    page: 0, width: 612, height: 792,
    spans: ['First line', 'continues here.'].map((text, index) => ({
      text, index, left: 0, top: index / 4, width: 0.9, height: 0.1,
    })),
  };
  const fetchPageText = vi.fn(async (index: number): Promise<RenderedPDFPageText> =>
    index === 0 ? pageText : { ...pageText, page: index, spans: [] },
  );
  const onRelocate = vi.fn();
  const stage = new PagedPDFStage(container, {
    bookId: manifest.book_id,
    manifest,
    theme: { ...DEFAULT_READER_THEME, flow: 'paginated' },
    bindReaderDocument: () => undefined,
    fetchPageText,
    onRelocate,
  });

  try {
    stage.goToPage(0, { kind: 'paged', page: 0, block: 1 });
    const mode = Array.from(container.querySelectorAll('button'))
      .find((button) => button.textContent === '文本重排')!;
    mode.click();
    await vi.waitFor(() => {
      expect(container.querySelector('.zr-pdf-reflow-text')?.textContent)
        .toBe('First line continues here.');
    });
    expect(container.querySelector('.zr-pdf-reflow-highlight')?.textContent).toBe('continues here.');
    expect(onRelocate).toHaveBeenLastCalledWith(expect.objectContaining({ pageIndex: 0 }));
    expect(container.querySelector('img')).toBeNull();

    stage.applyTheme({ ...DEFAULT_READER_THEME, fontSize: 24 });
    expect(container.querySelector<HTMLElement>('.zr-pdf-reflow-text')?.parentElement?.parentElement
      ?.style.getPropertyValue('--zr-pdf-text-size')).toBe('24px');

    expect(stage.next()).toBe(true);
    await vi.waitFor(() => expect(container.querySelector('img')?.alt).toBe('第 2 页'));
    container.querySelector('img')!.dispatchEvent(new Event('load'));
    expect(onRelocate).toHaveBeenLastCalledWith(expect.objectContaining({ pageIndex: 1 }));

    mode.click();
    expect(stage.pageIndex).toBe(1);
    expect(container.querySelector('[data-page-index="1"] img')).not.toBeNull();
  } finally {
    stage.destroy();
  }
});

function createMultiPageManifest(count: number, format: 'pdf' | 'cbz' = 'pdf'): BookManifest {
  return {
    ...manifest,
    format,
    total_weight: count,
    sections: Array.from({ length: count }, (_, index) => ({
      index,
      id: `page-${index}`,
      label: `Page ${index + 1}`,
      width: 612,
      height: 792,
      weight: 1,
      linear: true,
      start_frac: index / count,
      end_frac: (index + 1) / count,
    })),
  };
}

function trackCreatedImages() {
  const images: HTMLImageElement[] = [];
  const originalCreateElement = document.createElement.bind(document);
  const spy = vi.spyOn(document, 'createElement').mockImplementation(((
    tagName: string,
    options?: ElementCreationOptions,
  ) => {
    const el = originalCreateElement(tagName, options);
    if (tagName.toLowerCase() === 'img') images.push(el as HTMLImageElement);
    return el;
  }) as typeof document.createElement);
  return { images, restore: () => spy.mockRestore() };
}

it('directly reuses prefetched and in-flight paginated images with zero duplicate loads', () => {
  const tracker = trackCreatedImages();
  const multi = createMultiPageManifest(5, 'cbz');
  const onRelocate = vi.fn();
  const stage = new PagedPDFStage(document.createElement('div'), {
    bookId: multi.book_id,
    manifest: multi,
    theme: { ...DEFAULT_READER_THEME, flow: 'paginated' },
    bindReaderDocument: () => undefined,
    fetchPageText: async () => null,
    onRelocate,
  });

  try {
    stage.goToPage(0);
    const page0Img = stage.host.querySelector<HTMLImageElement>('[data-page-index="0"] img')!;
    expect(tracker.images).toHaveLength(1);
    page0Img.dispatchEvent(new Event('load'));
    expect(onRelocate).toHaveBeenLastCalledWith(expect.objectContaining({ pageIndex: 0 }));

    // Loading page 0 prefetches page 1 in the background.
    const prefetchedPage1 = tracker.images.find(
      (img) => img !== page0Img && img.getAttribute('src')?.includes('/pages/1/image'),
    )!;
    expect(prefetchedPage1).toBeDefined();
    prefetchedPage1.dispatchEvent(new Event('load'));

    // Next turn directly promotes the ready prefetched image with zero new image elements.
    const countBeforeNext = tracker.images.length;
    expect(stage.next()).toBe(true);
    const mountedPage1 = stage.host.querySelector<HTMLImageElement>('[data-page-index="1"] img')!;
    expect(mountedPage1).toBe(prefetchedPage1);
    expect(mountedPage1.dataset.loaded).toBe('true');
    expect(stage.host.querySelector('[data-zr-page-outgoing]')).toBeNull();
    expect(onRelocate).toHaveBeenLastCalledWith(expect.objectContaining({ pageIndex: 1 }));
    // Only page 2 prefetch should have been created after promoting page 1 (page 0 was kept).
    expect(tracker.images).toHaveLength(countBeforeNext + 1);
    const prefetchedPage2 = tracker.images.at(-1)!;
    expect(prefetchedPage2.getAttribute('src')).toContain('/pages/2/image');

    // Stepping back to page 0 reuses the preserved loaded image with zero new loads.
    const countBeforePrev = tracker.images.length;
    expect(stage.prev()).toBe(true);
    const remountedPage0 = stage.host.querySelector<HTMLImageElement>('[data-page-index="0"] img')!;
    expect(remountedPage0).toBe(page0Img);
    expect(remountedPage0.dataset.loaded).toBe('true');
    expect(tracker.images).toHaveLength(countBeforePrev);
    // Page 2 prefetch is outside [0 + 1] and was aborted to stay within budget.
    expect(prefetchedPage2.hasAttribute('src')).toBe(false);

    // Move back to page 1 (already cached), then turn to page 2 while page 2's prefetch is in flight.
    expect(stage.next()).toBe(true);
    const inFlightPage2 = tracker.images.at(-1)!;
    expect(inFlightPage2.getAttribute('src')).toContain('/pages/2/image');
    const countBeforeInFlightTurn = tracker.images.length;
    expect(stage.next()).toBe(true);
    expect(tracker.images).toHaveLength(countBeforeInFlightTurn);
    const mountedPage2 = stage.host.querySelector<HTMLImageElement>('[data-page-index="2"] img')!;
    expect(mountedPage2).toBe(inFlightPage2);
    // Page 1 remains visible underneath as outgoing backdrop until page 2 finishes loading.
    expect(stage.host.querySelector('[data-zr-page-outgoing="1"] img')).toBe(prefetchedPage1);
    inFlightPage2.dispatchEvent(new Event('load'));
    expect(mountedPage2.dataset.loaded).toBe('true');
    expect(stage.host.querySelector('[data-zr-page-outgoing]')).toBeNull();
    expect(onRelocate).toHaveBeenLastCalledWith(expect.objectContaining({ pageIndex: 2 }));
  } finally {
    stage.destroy();
    tracker.restore();
  }
});

it('prioritizes the PDF image on a cold jump and fetches text only for the committed page', async () => {
  const tracker = trackCreatedImages();
  const multi = createMultiPageManifest(8, 'pdf');
  const fetchPageText = vi.fn<(page: number) => Promise<null>>().mockResolvedValue(null);
  const stage = new PagedPDFStage(document.createElement('div'), {
    bookId: multi.book_id, manifest: multi, fetchPageText,
    theme: { ...DEFAULT_READER_THEME, flow: 'paginated' },
    bindReaderDocument: () => undefined, onRelocate: vi.fn(),
  });
  const controller = new AbortController();
  try {
    stage.goToPage(0);
    tracker.images[0].dispatchEvent(new Event('load'));
    fetchPageText.mockClear();
    const first = stage.goToReadyPage(3, null, controller.signal);
    const last = stage.goToReadyPage(6, null, controller.signal);
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    const image = tracker.images.find(img => img.src.includes('/pages/6/image'))!;
    const requestsBeforeImage = fetchPageText.mock.calls.length;
    image.dispatchEvent(new Event('load'));
    await last;
    expect(requestsBeforeImage).toBe(0);
    expect(stage.pageIndex).toBe(6);
    expect(fetchPageText.mock.calls.map(([page]) => page)).toEqual([6]);
  } finally {
    controller.abort();
    stage.destroy();
    tracker.restore();
  }
});

it('handles rapid paginated turns without blanking, ghosting, or intermediate progress writes', () => {
  const multi = createMultiPageManifest(6, 'pdf');
  const onRelocate = vi.fn();
  const stage = new PagedPDFStage(document.createElement('div'), {
    bookId: multi.book_id,
    manifest: multi,
    theme: { ...DEFAULT_READER_THEME, flow: 'paginated' },
    bindReaderDocument: () => undefined,
    fetchPageText: async () => null,
    onRelocate,
  });

  try {
    stage.goToPage(0);
    const page0Img = stage.host.querySelector<HTMLImageElement>('[data-page-index="0"] img')!;
    page0Img.dispatchEvent(new Event('load'));
    expect(onRelocate).toHaveBeenCalledTimes(1);

    // Rapidly turn 0 -> 1 -> 2 -> 3 -> 4 while no target image has finished loading.
    expect(stage.next()).toBe(true);
    const img1 = stage.host.querySelector<HTMLImageElement>('[data-page-index="1"] img')!;
    expect(stage.next()).toBe(true);
    const img2 = stage.host.querySelector<HTMLImageElement>('[data-page-index="2"] img')!;
    expect(stage.next()).toBe(true);
    const img3 = stage.host.querySelector<HTMLImageElement>('[data-page-index="3"] img')!;
    expect(stage.next()).toBe(true);
    const img4 = stage.host.querySelector<HTMLImageElement>('[data-page-index="4"] img')!;

    expect(stage.pageIndex).toBe(4);
    // Intermediate image loads were cancelled immediately.
    expect(img1.hasAttribute('src')).toBe(false);
    expect(img2.hasAttribute('src')).toBe(false);
    expect(img3.hasAttribute('src')).toBe(false);
    expect(img4.getAttribute('src')).toContain('/pages/4/image');

    // Page 0 stays visible underneath with no blank flash while page 4 loads.
    expect(stage.host.querySelector('[data-zr-page-outgoing="0"] img')).toBe(page0Img);
    expect(stage.host.querySelectorAll('[data-page-index]')).toHaveLength(1);
    expect(onRelocate).toHaveBeenCalledTimes(1);

    // Once final target page 4 finishes, outgoing backdrop is evicted and progress updates once.
    img4.dispatchEvent(new Event('load'));
    expect(stage.host.querySelector('[data-zr-page-outgoing]')).toBeNull();
    expect(stage.host.querySelectorAll('[data-page-index]')).toHaveLength(1);
    expect(img4.dataset.loaded).toBe('true');
    expect(onRelocate).toHaveBeenCalledTimes(2);
    expect(onRelocate).toHaveBeenLastCalledWith(expect.objectContaining({ pageIndex: 4 }));

    // Rapidly turn forward to 5 (cold) and immediately back to 4 before 5 loads -> reclaims 4.
    expect(stage.next()).toBe(true);
    expect(stage.host.querySelector('[data-zr-page-outgoing="4"] img')).toBe(img4);
    expect(stage.prev()).toBe(true);
    expect(stage.host.querySelector('[data-zr-page-outgoing]')).toBeNull();
    expect(stage.host.querySelector('[data-page-index="4"] img')).toBe(img4);
    expect(img4.dataset.loaded).toBe('true');
  } finally {
    stage.destroy();
  }
});

it('reuses the mounted loaded image on same-page goToReadyPage without refetching', async () => {
  const tracker = trackCreatedImages();
  const pageText: RenderedPDFPageText = {
    page: 0,
    width: 612,
    height: 792,
    spans: [
      { text: 'Alpha', index: 0, left: 0, top: 0.1, width: 0.4, height: 0.05 },
      { text: 'Beta', index: 1, left: 0, top: 0.2, width: 0.4, height: 0.05 },
    ],
  };
  const onRelocate = vi.fn();
  const stage = new PagedPDFStage(document.createElement('div'), {
    bookId: manifest.book_id,
    manifest,
    theme: { ...DEFAULT_READER_THEME, flow: 'paginated' },
    bindReaderDocument: () => undefined,
    fetchPageText: async () => pageText,
    onRelocate,
  });

  try {
    stage.goToPage(0);
    const mountedImg = stage.host.querySelector<HTMLImageElement>('[data-page-index="0"] img')!;
    mountedImg.dispatchEvent(new Event('load'));
    await vi.waitFor(() => expect(stage.host.querySelectorAll('.zr-pdf-text-span')).toHaveLength(2));

    const imageCountBefore = tracker.images.length;
    await stage.goToReadyPage(
      0,
      { kind: 'paged', page: 0, block: 1 },
      new AbortController().signal,
      true,
    );

    expect(tracker.images).toHaveLength(imageCountBefore);
    expect(stage.host.querySelector('[data-page-index="0"] img')).toBe(mountedImg);
    expect(mountedImg.dataset.loaded).toBe('true');
    expect(stage.host.querySelector('.zr-pdf-image-highlight')?.textContent).toBe('Beta');
  } finally {
    stage.destroy();
    tracker.restore();
  }
});

it('keeps the loaded image visible while upgrading resolution across rapid zoom steps', () => {
  vi.stubGlobal('innerWidth', 1000);
  vi.stubGlobal('devicePixelRatio', 1);
  const tracker = trackCreatedImages();
  const multi = createMultiPageManifest(3, 'pdf');
  const stage = new PagedPDFStage(document.createElement('div'), {
    bookId: multi.book_id,
    manifest: multi,
    theme: { ...DEFAULT_READER_THEME, flow: 'paginated' },
    bindReaderDocument: () => undefined,
    fetchPageText: async () => null,
    onRelocate: vi.fn(),
  });

  try {
    stage.goToPage(0);
    const slot = stage.host.querySelector<HTMLDivElement>('[data-page-index="0"]')!;
    const initialImg = slot.querySelector<HTMLImageElement>('img')!;
    expect(initialImg.getAttribute('src')).toContain('w=1200');
    initialImg.dispatchEvent(new Event('load'));

    // Page 1 prefetch at w=1200 exists before zoom.
    const stalePrefetch = tracker.images.find(
      (img) => img !== initialImg && img.getAttribute('src')?.includes('/pages/1/image?w=1200'),
    )!;
    expect(stalePrefetch).toBeDefined();

    const zoomIn = stage.host.querySelector<HTMLButtonElement>('[aria-label="放大页面"]')!;
    const zoomOut = stage.host.querySelector<HTMLButtonElement>('[aria-label="缩小页面"]')!;

    // Rapidly zoom 100% -> 125% -> 150% -> 200% (crosses 1400px raster threshold at 200%).
    zoomIn.click();
    zoomIn.click();
    zoomIn.click();
    expect(stage.host.querySelector('[role="status"]')?.textContent).toBe('200%');
    // Stale w=1200 prefetch was aborted on zoom resolution change.
    expect(stalePrefetch.hasAttribute('src')).toBe(false);
    // Visible loaded image stays mounted and loaded while w=2000 upgrades offscreen (zero blank flash).
    expect(slot.querySelector('img')).toBe(initialImg);
    expect(initialImg.dataset.loaded).toBe('true');

    const upgradeImg = tracker.images.find(
      (img) => img !== initialImg && img.getAttribute('src')?.includes('/pages/0/image?w=2000'),
    )!;
    expect(upgradeImg).toBeDefined();

    // Stepping back to 150% before w=2000 finishes cancels the in-flight upgrade cleanly.
    zoomOut.click();
    expect(upgradeImg.hasAttribute('src')).toBe(false);
    expect(slot.querySelector('img')).toBe(initialImg);
    expect(initialImg.dataset.loaded).toBe('true');

    // Zooming back up to 200% starts one fresh w=2000 upgrade and swaps atomically on load.
    zoomIn.click();
    const finalUpgrade = tracker.images.at(-1)!;
    expect(finalUpgrade.getAttribute('src')).toContain('/pages/0/image?w=2000');
    finalUpgrade.dispatchEvent(new Event('load'));
    expect(slot.querySelector('img')).toBe(finalUpgrade);
    expect(finalUpgrade.dataset.loaded).toBe('true');
    expect(initialImg.hasAttribute('src')).toBe(false);
  } finally {
    stage.destroy();
    tracker.restore();
    vi.unstubAllGlobals();
  }
});

it('defers cold paginated PDF text-layer fetches across rapid turns until the landing image loads', async () => {
  const multi = createMultiPageManifest(6, 'pdf');
  const fetchPageText = vi.fn(async (page: number): Promise<RenderedPDFPageText> => ({
    page,
    width: 612,
    height: 792,
    spans: [{ text: `Page ${page + 1} text`, index: 0, left: 0.1, top: 0.1, width: 0.5, height: 0.05 }],
  }));
  const stage = new PagedPDFStage(document.createElement('div'), {
    bookId: multi.book_id,
    manifest: multi,
    theme: { ...DEFAULT_READER_THEME, flow: 'paginated' },
    bindReaderDocument: () => undefined,
    fetchPageText,
    onRelocate: vi.fn(),
  });

  try {
    // Initial page 0 opens and fetches text immediately.
    stage.goToPage(0);
    const page0Img = stage.host.querySelector<HTMLImageElement>('[data-page-index="0"] img')!;
    expect(page0Img.fetchPriority).toBe('high');
    page0Img.dispatchEvent(new Event('load'));
    await vi.waitFor(() => expect(fetchPageText).toHaveBeenCalledWith(0, undefined));
    fetchPageText.mockClear();

    // Rapidly turn 0 -> 1 -> 2 -> 3 -> 4 before any intermediate image finishes loading.
    stage.goToPage(1);
    stage.goToPage(2);
    stage.goToPage(3);
    stage.goToPage(4);

    // None of the superseded pages (1, 2, 3) nor the still-loading page 4 fetched text yet.
    expect(fetchPageText).not.toHaveBeenCalled();

    // Once the final page 4 image finishes loading, only page 4 fetches and mounts its text layer.
    const page4Img = stage.host.querySelector<HTMLImageElement>('[data-page-index="4"] img')!;
    expect(page4Img.fetchPriority).toBe('high');
    page4Img.dispatchEvent(new Event('load'));
    await vi.waitFor(() =>
      expect(stage.host.querySelector('[data-page-index="4"] .zr-pdf-text-span')?.textContent)
        .toBe('Page 5 text'),
    );
    expect(fetchPageText).toHaveBeenCalledTimes(1);
    expect(fetchPageText).toHaveBeenCalledWith(4, undefined);
  } finally {
    stage.destroy();
  }
});

it('scrolls PDF image search matches without endBlock into view across cold jumps, same-page reuse, and scrolled flow', async () => {
  const multi = createMultiPageManifest(3, 'pdf');
  const pageTexts: Record<number, RenderedPDFPageText> = {
    0: {
      page: 0,
      width: 612,
      height: 792,
      spans: [
        { text: 'Header line', index: 0, left: 0.1, top: 0.05, width: 0.4, height: 0.04 },
        { text: 'Middle match', index: 1, left: 0.1, top: 0.5, width: 0.4, height: 0.04 },
        { text: 'Bottom match', index: 2, left: 0.1, top: 0.9, width: 0.4, height: 0.04 },
      ],
    },
    1: {
      page: 1,
      width: 612,
      height: 792,
      spans: [
        { text: 'Page two top', index: 0, left: 0.1, top: 0.1, width: 0.4, height: 0.04 },
        { text: 'Page two target', index: 1, left: 0.1, top: 0.85, width: 0.4, height: 0.04 },
      ],
    },
  };
  const scrolledBlocks: string[] = [];
  const scrollIntoViewSpy = vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(
    function (this: HTMLElement) {
      scrolledBlocks.push(this.dataset.zrBlock ?? '');
    },
  );
  const tracker = trackCreatedImages();
  const stage = new PagedPDFStage(document.createElement('div'), {
    bookId: multi.book_id,
    manifest: multi,
    theme: { ...DEFAULT_READER_THEME, flow: 'paginated' },
    bindReaderDocument: () => undefined,
    fetchPageText: async (page) => pageTexts[page] ?? null,
    onRelocate: vi.fn(),
  });

  try {
    const searchHitBottom = parseReaderLocator('zr:v1:page=0&blk=2&off=0&eoff=6') as ParsedPagedLocator;
    expect(searchHitBottom.block).toBe(2);
    expect(searchHitBottom.endBlock).toBeUndefined();

    // 1. Cold jump to a search hit without endBlock in paginated image mode.
    const jump0 = stage.goToReadyPage(0, searchHitBottom, new AbortController().signal, true);
    await vi.waitFor(() =>
      expect(tracker.images.some((img) => img.src.includes('/pages/0/image'))).toBe(true),
    );
    tracker.images.find((img) => img.src.includes('/pages/0/image'))!.dispatchEvent(new Event('load'));
    await jump0;

    expect(stage.host.querySelector('.zr-pdf-image-highlight')?.textContent).toBe('Bottom match');
    expect(scrolledBlocks).toEqual(['2']);
    expect(scrollIntoViewSpy).toHaveBeenLastCalledWith({ block: 'center' });

    // 2. Same-page jump to another search hit (reuseMountedPage path).
    scrolledBlocks.length = 0;
    const searchHitMid = parseReaderLocator('zr:v1:page=0&blk=1&off=0&eoff=6') as ParsedPagedLocator;
    await stage.goToReadyPage(0, searchHitMid, new AbortController().signal, true);

    expect(stage.host.querySelector('.zr-pdf-image-highlight')?.textContent).toBe('Middle match');
    expect(scrolledBlocks).toEqual(['1']);

    // 3. Saved annotation locator (with endBlock) still scrolls into view without search highlight class.
    scrolledBlocks.length = 0;
    const savedAnnotation = parseReaderLocator(
      'zr:v1:page=0&blk=0&off=0&eblk=0&eoff=6',
    ) as ParsedPagedLocator;
    expect(savedAnnotation.endBlock).toBe(0);
    await stage.goToReadyPage(0, savedAnnotation, new AbortController().signal, true);

    expect(stage.host.querySelector('.zr-pdf-image-highlight')).toBeNull();
    expect(scrolledBlocks).toEqual(['0']);

    // 4. Scrolled flow search hit without endBlock also scrolls into view.
    stage.applyTheme({ ...DEFAULT_READER_THEME, flow: 'scrolled' });
    scrolledBlocks.length = 0;
    const scrolledSearchHit = parseReaderLocator('zr:v1:page=1&blk=1&off=0&eoff=8') as ParsedPagedLocator;
    const jump1 = stage.goToReadyPage(1, scrolledSearchHit, new AbortController().signal, true);
    await vi.waitFor(() =>
      expect(tracker.images.some((img) => img.src.includes('/pages/1/image'))).toBe(true),
    );
    tracker.images
      .filter((img) => img.src.includes('/pages/1/image'))
      .at(-1)!
      .dispatchEvent(new Event('load'));
    await jump1;

    expect(stage.host.querySelector('[data-page-index="1"] .zr-pdf-image-highlight')?.textContent)
      .toBe('Page two target');
    expect(scrolledBlocks).toContain('1');
  } finally {
    stage.destroy();
    tracker.restore();
    scrollIntoViewSpy.mockRestore();
  }
});

it('scrolls tall overflowing PDF pages before turning in paginated mode and turns directly when pages fit', async () => {
  const multi = createMultiPageManifest(3, 'pdf');
  const stage = new PagedPDFStage(document.createElement('div'), {
    bookId: multi.book_id,
    manifest: multi,
    theme: { ...DEFAULT_READER_THEME, flow: 'paginated' },
    bindReaderDocument: () => undefined,
    fetchPageText: async (page) => ({
      page,
      width: 612,
      height: 792,
      spans: [{ text: `Reflow page ${page + 1}`, index: 0, left: 0, top: 0.1, width: 0.8, height: 0.05 }],
    }),
    onRelocate: vi.fn(),
  });
  const scroll = stage.host.querySelector<HTMLElement>('.zr-pdf-scroll')!;
  let clientHeight = 680;
  let scrollHeight = 1145;
  vi.spyOn(scroll, 'clientHeight', 'get').mockImplementation(() => clientHeight);
  vi.spyOn(scroll, 'scrollHeight', 'get').mockImplementation(() => scrollHeight);

  try {
    // 1. Tall overflowing page in paginated image mode (680px viewport, 1145px tall A4 page).
    stage.goToPage(0);
    stage.host.querySelector<HTMLImageElement>('[data-page-index="0"] img')!.dispatchEvent(new Event('load'));
    expect(scroll.scrollTop).toBe(0);

    // First next() scrolls down within page 0 instead of skipping the bottom half.
    expect(stage.next()).toBe(true);
    expect(stage.pageIndex).toBe(0);
    expect(scroll.scrollTop).toBe(465);

    // Second next() is at the bottom of page 0, so it turns to page 1.
    expect(stage.next()).toBe(true);
    expect(stage.pageIndex).toBe(1);
    stage.host.querySelector<HTMLImageElement>('[data-page-index="1"] img')!.dispatchEvent(new Event('load'));
    expect(scroll.scrollTop).toBe(0);

    // prev() from the top of page 1 switches back to page 0 and lands at its bottom.
    expect(stage.prev()).toBe(true);
    expect(stage.pageIndex).toBe(0);
    expect(scroll.scrollTop).toBe(465);

    // prev() inside page 0 scrolls back to the top before stopping at page 0 start.
    expect(stage.prev()).toBe(true);
    expect(stage.pageIndex).toBe(0);
    expect(scroll.scrollTop).toBe(0);
    expect(stage.prev()).toBe(false);

    // On the last page when tall, next() still scrolls to its bottom before returning false.
    stage.goToPage(2);
    stage.host.querySelector<HTMLImageElement>('[data-page-index="2"] img')!.dispatchEvent(new Event('load'));
    expect(scroll.scrollTop).toBe(0);
    expect(stage.next()).toBe(true);
    expect(stage.pageIndex).toBe(2);
    expect(scroll.scrollTop).toBe(465);
    expect(stage.next()).toBe(false);

    // 2. Tall overflowing page in paginated PDF text reflow mode.
    stage.goToPage(0);
    stage.host.querySelector<HTMLButtonElement>('.zr-pdf-text-mode')!.click();
    await vi.waitFor(() => expect(stage.host.querySelector('.zr-pdf-reflow-text')).not.toBeNull());
    scroll.scrollTop = 0;
    expect(stage.next()).toBe(true);
    expect(stage.pageIndex).toBe(0);
    expect(scroll.scrollTop).toBe(465);
    expect(stage.next()).toBe(true);
    expect(stage.pageIndex).toBe(1);
    await vi.waitFor(() =>
      expect(stage.host.querySelector('.zr-pdf-reflow-text')?.textContent).toContain('Reflow page 2'),
    );
    expect(scroll.scrollTop).toBe(0);
    expect(stage.prev()).toBe(true);
    expect(stage.pageIndex).toBe(0);
    await vi.waitFor(() =>
      expect(stage.host.querySelector('.zr-pdf-reflow-text')?.textContent).toContain('Reflow page 1'),
    );
    expect(scroll.scrollTop).toBe(465);

    // 3. Non-overflowing page turns directly without scrolling.
    stage.host.querySelector<HTMLButtonElement>('.zr-pdf-text-mode')!.click();
    clientHeight = 900;
    scrollHeight = 820;
    scroll.scrollTop = 0;
    stage.host.querySelector<HTMLImageElement>('[data-page-index="0"] img')?.dispatchEvent(new Event('load'));
    expect(stage.next()).toBe(true);
    expect(stage.pageIndex).toBe(1);
    expect(scroll.scrollTop).toBe(0);
  } finally {
    stage.destroy();
  }
});

it('respects prefers-reduced-motion and theme.animated on paginated PDF page transitions', () => {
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

  const multi = createMultiPageManifest(4, 'cbz');
  let stage: PagedPDFStage | undefined;
  try {
    // 1. Reduced motion active: no data-zr-page-transition="enter" on pending swap or instant turns.
    stage = new PagedPDFStage(document.createElement('div'), {
      bookId: multi.book_id,
      manifest: multi,
      theme: { ...DEFAULT_READER_THEME, flow: 'paginated', animated: true },
      bindReaderDocument: () => undefined,
      fetchPageText: async () => null,
      onRelocate: vi.fn(),
    });
    stage.goToPage(0);
    stage.host.querySelector<HTMLImageElement>('[data-page-index="0"] img')!.dispatchEvent(new Event('load'));
    expect(stage.next()).toBe(true);
    const page1Slot = stage.host.querySelector<HTMLDivElement>('[data-page-index="1"]')!;
    page1Slot.querySelector('img')!.dispatchEvent(new Event('load'));
    expect(page1Slot.dataset.zrPageTransition).toBeUndefined();
    expect(page1Slot.dataset.zrPageDirection).toBeUndefined();

    // 2. Reduced motion disabled: forward/backward turns apply enter transition and direction.
    reduced = false;
    for (const listener of listeners) {
      listener({ matches: false } as MediaQueryListEvent);
    }
    expect(stage.next()).toBe(true);
    const page2Slot = stage.host.querySelector<HTMLDivElement>('[data-page-index="2"]')!;
    page2Slot.querySelector('img')!.dispatchEvent(new Event('load'));
    expect(page2Slot.dataset.zrPageTransition).toBe('enter');
    expect(page2Slot.dataset.zrPageDirection).toBe('next');

    // Enabling reduced motion mid-session immediately strips active transition attributes.
    reduced = true;
    for (const listener of listeners) {
      listener({ matches: true } as MediaQueryListEvent);
    }
    expect(page2Slot.dataset.zrPageTransition).toBeUndefined();
    expect(page2Slot.dataset.zrPageDirection).toBeUndefined();

    // 3. theme.animated = false also suppresses page transitions even when reduced motion is off.
    reduced = false;
    for (const listener of listeners) {
      listener({ matches: false } as MediaQueryListEvent);
    }
    stage.applyTheme({ ...DEFAULT_READER_THEME, flow: 'paginated', animated: false });
    expect(stage.prev()).toBe(true);
    const backSlot = stage.host.querySelector<HTMLDivElement>('[data-page-index="1"]')!;
    expect(backSlot.dataset.zrPageTransition).toBeUndefined();
    expect(backSlot.dataset.zrPageDirection).toBeUndefined();

    stage.destroy();
    stage = undefined;
    expect(removeEventListener).toHaveBeenCalledTimes(1);
    expect(listeners.size).toBe(0);
  } finally {
    stage?.destroy();
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: originalMatchMedia,
    });
  }
});

it('deduplicates unchanged onRelocate emissions and avoids redundant resize reflows in PagedPDFStage', async () => {
  vi.useFakeTimers();
  const multi = createMultiPageManifest(3, 'pdf');
  let resolveText0!: (value: RenderedPDFPageText) => void;
  const text0Promise = new Promise<RenderedPDFPageText>((resolve) => {
    resolveText0 = resolve;
  });
  const fetchPageText = vi.fn((page: number) =>
    page === 0
      ? text0Promise
      : Promise.resolve({
          page,
          width: 612,
          height: 792,
          spans: [{ text: `Page ${page + 1}`, index: 0, left: 0.1, top: 0.1, width: 0.5, height: 0.05 }],
        }),
  );
  const onRelocate = vi.fn();
  const stage = new PagedPDFStage(document.createElement('div'), {
    bookId: multi.book_id,
    manifest: multi,
    theme: { ...DEFAULT_READER_THEME, flow: 'paginated' },
    bindReaderDocument: () => undefined,
    fetchPageText,
    onRelocate,
  });

  try {
    stage.goToPage(0);
    stage.host.querySelector<HTMLImageElement>('[data-page-index="0"] img')!.dispatchEvent(new Event('load'));
    expect(onRelocate).toHaveBeenCalledTimes(1);
    expect(onRelocate).toHaveBeenLastCalledWith(expect.objectContaining({ pageIndex: 0 }));

    // Async text layer finishing for the already-reported page 0 must NOT emit a duplicate relocate.
    resolveText0({
      page: 0,
      width: 612,
      height: 792,
      spans: [{ text: 'Page 1 text', index: 0, left: 0.1, top: 0.1, width: 0.5, height: 0.05 }],
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(stage.host.querySelector('[data-page-index="0"] .zr-pdf-text-span')?.textContent)
      .toBe('Page 1 text');
    expect(onRelocate).toHaveBeenCalledTimes(1);

    // Same-page reuse jump must NOT emit a duplicate relocate.
    await stage.goToReadyPage(0, { kind: 'paged', page: 0, block: 0 }, new AbortController().signal, true);
    expect(onRelocate).toHaveBeenCalledTimes(1);

    // Real page turn emits synchronously once the target page loads.
    expect(stage.next()).toBe(true);
    stage.host.querySelector<HTMLImageElement>('[data-page-index="1"] img')!.dispatchEvent(new Event('load'));
    expect(onRelocate).toHaveBeenCalledTimes(2);
    expect(onRelocate).toHaveBeenLastCalledWith(expect.objectContaining({ pageIndex: 1 }));

    // Switching flow triggers rebuildMode(), resetting deduplication and avoiding redundant no-op resize work.
    stage.applyTheme({ ...DEFAULT_READER_THEME, flow: 'scrolled' });
    const page1ScrolledImg = stage.host.querySelector<HTMLImageElement>('[data-page-index="1"] img')!;
    page1ScrolledImg.dispatchEvent(new Event('load'));
    expect(onRelocate).toHaveBeenCalledTimes(3);

    // Multiple resize events with unchanged dimensions coalesce and do not re-render window.
    const renderWindowSpy = vi.spyOn(stage as unknown as { renderWindow: () => void }, 'renderWindow');
    window.dispatchEvent(new Event('resize'));
    window.dispatchEvent(new Event('resize'));
    vi.advanceTimersToNextFrame();
    expect(renderWindowSpy).not.toHaveBeenCalled();
  } finally {
    stage.destroy();
    vi.useRealTimers();
  }
});

it('positions the PDF zoom bar above --reader-frame-bottom-space so the mobile quick dock cannot occlude it', () => {
  const container = document.createElement('div');
  const stage = new PagedPDFStage(container, {
    bookId: manifest.book_id,
    manifest,
    theme: { ...DEFAULT_READER_THEME, flow: 'paginated' },
    bindReaderDocument: () => undefined,
    fetchPageText: async () => null,
    onRelocate: vi.fn(),
  });

  try {
    const zoomBar = stage.host.querySelector<HTMLElement>('.zr-pdf-zoom-bar');
    expect(zoomBar).not.toBeNull();
    expect(zoomBar!.className).toContain(
      'bottom-[calc(var(--reader-frame-bottom-space,var(--status-bar-reserved,2.75rem))+0.75rem)]',
    );
  } finally {
    stage.destroy();
  }
});
