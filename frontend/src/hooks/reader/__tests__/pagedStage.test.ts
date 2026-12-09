import { expect, it, vi } from 'vitest';
import { DEFAULT_READER_THEME } from '@/hooks/useReaderTheme';
import { PagedPDFStage } from '../pagedStage';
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

it('locates the closest of 1,000 mixed-height pages with logarithmic geometry reads', () => {
  vi.useFakeTimers();
  const container = document.createElement('div');
  const template = manifest.sections[0];
  const sections = Array.from({ length: 1_000 }, (_, index) => ({
    ...template, index, width: 612, height: 600 + (index % 3) * 100,
  }));
  const stage = new PagedPDFStage(container, {
    bookId: manifest.book_id,
    manifest: { ...manifest, sections },
    theme: { ...DEFAULT_READER_THEME, flow: 'scrolled' },
    bindReaderDocument: () => undefined,
    fetchPageText: async () => null,
    onRelocate: vi.fn(),
  });

  try {
    stage.goToPage(0);
    const scroll = container.querySelector('.zr-pdf-scroll')!;
    const slots = Array.from(container.querySelectorAll('[data-page-index]'));
    let top = 0;
    const centers = sections.map(({ height }) => {
      const center = top + height / 2;
      top += height + 16;
      return center;
    });
    let reference = 0;
    let reads = 0;
    vi.spyOn(scroll, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 800));
    slots.forEach((slot, index) => {
      const height = sections[index].height;
      vi.spyOn(slot, 'getBoundingClientRect').mockImplementation(() => {
        reads += 1;
        return new DOMRect(0, centers[index] - height / 2 - reference + 280, 612, height);
      });
    });

    for (const [position, expected] of [
      [centers[999] + 800, 999],
      [(centers[750] + centers[751]) / 2, 750],
      [centers[750] + (centers[751] - centers[750]) * 0.6, 751],
      [centers[0] - 800, 0],
    ]) {
      reads = 0;
      reference = position;
      scroll.dispatchEvent(new Event('scroll'));
      vi.advanceTimersByTime(100);
      expect(stage.pageIndex).toBe(expected);
      expect(reads).toBeLessThanOrEqual(12);
    }
  } finally {
    stage.destroy();
    vi.useRealTimers();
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
