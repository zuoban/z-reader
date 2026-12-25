import { expect, it, vi } from 'vitest';
import { DEFAULT_READER_THEME } from '@/hooks/useReaderTheme';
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
