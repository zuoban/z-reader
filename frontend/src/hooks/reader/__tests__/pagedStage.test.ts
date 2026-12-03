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
