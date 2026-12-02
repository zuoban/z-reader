import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useServerReader } from '@/hooks/useServerReader';
import { DEFAULT_READER_THEME, type ReaderTheme } from '@/hooks/useReaderTheme';
import { api } from '@/lib/api';
import type {
  BookManifest,
  ReaderViewHandle,
  RenderedPDFPageText,
  RenderedSection,
} from '@/lib/types';

const REFLOW_MANIFEST: BookManifest = {
  book_id: 'epub-1',
  format: 'epub',
  mode: 'reflow',
  title: 'Server EPUB',
  author: 'Test Author',
  language: 'zh-CN',
  dir: 'ltr',
  total_weight: 200,
  toc: [
    { label: '第一章', href: 'zr:v1:sec=0', section: 0 },
    { label: '第二章', href: 'zr:v1:sec=1', section: 1 },
  ],
  sections: [
    { index: 0, id: 'ch1', label: '第一章', weight: 100, linear: true, start_frac: 0, end_frac: 0.5 },
    { index: 1, id: 'ch2', label: '第二章', weight: 100, linear: true, start_frac: 0.5, end_frac: 1 },
  ],
};

const REFLOW_SECTIONS: Record<number, RenderedSection> = {
  0: {
    index: 0,
    css: 'p { margin-bottom: 1em; }',
    html: '<h1 id="ch1" data-zr-block="0">第一章 开篇</h1><p data-zr-block="1">Hello Server Reader. <a href="#" data-zr-href="zr:v1:sec=1">去第二章</a> <a href="https://example.com/ref">外链</a></p>',
    block_count: 2,
    char_count: 42,
  },
  1: {
    index: 1,
    css: '',
    html: '<h1 id="ch2" data-zr-block="0">第二章 续篇</h1><p data-zr-block="1">第二章第一句。第二章第二句！</p>',
    block_count: 2,
    char_count: 20,
  },
};

const PDF_MANIFEST: BookManifest = {
  book_id: 'pdf-1',
  format: 'pdf',
  mode: 'paged',
  title: 'Server PDF',
  author: 'PDF Author',
  total_weight: 2,
  toc: [
    { label: 'Page 1', href: 'zr:v1:page=0', section: 0 },
    { label: 'Page 2', href: 'zr:v1:page=1', section: 1 },
  ],
  sections: [
    { index: 0, id: 'p0', label: 'Page 1', weight: 1, linear: true, start_frac: 0, end_frac: 0.5, width: 612, height: 792 },
    { index: 1, id: 'p1', label: 'Page 2', weight: 1, linear: true, start_frac: 0.5, end_frac: 1, width: 612, height: 792 },
  ],
};

const PDF_TEXTS: Record<number, RenderedPDFPageText> = {
  0: {
    page: 0,
    width: 612,
    height: 792,
    spans: [{ index: 0, left: 0.1, top: 0.1, width: 0.4, height: 0.04, text: 'Hello PDF Page 1' }],
  },
  1: {
    page: 1,
    width: 612,
    height: 792,
    spans: [{ index: 0, left: 0.1, top: 0.1, width: 0.4, height: 0.04, text: 'Hello PDF Page 2' }],
  },
};

describe('useServerReader', () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement('div');
    Object.defineProperty(container, 'clientWidth', { configurable: true, value: 900 });
    Object.defineProperty(container, 'clientHeight', { configurable: true, value: 700 });
    document.body.appendChild(container);
    vi.restoreAllMocks();
  });

  afterEach(() => {
    container.remove();
    vi.restoreAllMocks();
  });

  it('mounts reflow Shadow DOM reader, prefetches adjacent chapter, handles links and TTS without downloading full book', async () => {
    const manifestSpy = vi.spyOn(api, 'getBookManifest').mockResolvedValue(REFLOW_MANIFEST);
    const sectionSpy = vi.spyOn(api, 'getBookSection').mockImplementation(async (_id, idx) => REFLOW_SECTIONS[idx]);

    const containerRef = { current: container };
    const viewRef: { current: ReaderViewHandle | null } = { current: null };
    const updateProgress = vi.fn();
    const onInternalJump = vi.fn();
    const bindReaderDocument = vi.fn(() => vi.fn());

    const { result, unmount } = renderHook(
      ({ theme }: { theme: ReaderTheme }) =>
        useServerReader({
          bookId: 'epub-1',
          containerRef,
          viewRef,
          isAuthenticated: true,
          progressLoading: false,
          progress: null,
          theme,
          getStylesheet: () => ':host { color: #222; }',
          updateProgress,
          bindReaderDocument,
          onInternalJump,
        }),
      { initialProps: { theme: DEFAULT_READER_THEME } },
    );

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBeNull();
    expect(result.current.bookTitle).toBe('Server EPUB');
    expect(result.current.bookAuthor).toBe('Test Author');
    expect(result.current.renderMode).toBe('reflow');
    expect(result.current.isTtsSupported).toBe(true);
    expect(manifestSpy).toHaveBeenCalledWith('epub-1', expect.any(AbortSignal));
    expect(sectionSpy).toHaveBeenCalledWith('epub-1', 0, expect.any(AbortSignal));
    // Adjacent chapter 1 prefetched in background
    await waitFor(() => expect(sectionSpy).toHaveBeenCalledWith('epub-1', 1, undefined));

    const host = container.querySelector('[data-zr-reader="reflow"]') as HTMLElement & {
      __zrHandle?: ReaderViewHandle;
    };
    expect(host).toBeTruthy();
    expect(host.shadowRoot?.textContent).toContain('Hello Server Reader.');
    expect(host.__zrHandle).toBe(viewRef.current);

    // External link opens safely with noopener,noreferrer
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    const extLink = host.shadowRoot?.querySelector('a[href="https://example.com/ref"]') as HTMLAnchorElement;
    extLink.click();
    expect(openSpy).toHaveBeenCalledWith('https://example.com/ref', '_blank', 'noopener,noreferrer');

    // Internal link triggers onInternalJump and navigates to section 1
    const intLink = host.shadowRoot?.querySelector('a[data-zr-href="zr:v1:sec=1"]') as HTMLAnchorElement;
    act(() => {
      intLink.click();
    });
    await waitFor(() => {
      expect(host.shadowRoot?.textContent).toContain('第二章 续篇');
    });
    expect(onInternalJump).toHaveBeenCalledTimes(1);

    // TTS iterates across detached + live chapters without changing active section
    const sentences: Array<{ text: string; cfi: string; sectionIndex: number }> = [];
    for await (const s of viewRef.current!.getTTSSentences!('zr:v1:sec=0')) {
      sentences.push({ text: s.text, cfi: s.cfi, sectionIndex: s.sectionIndex });
    }
    expect(sentences.some((s) => s.sectionIndex === 0)).toBe(true);
    expect(sentences.some((s) => s.sectionIndex === 1 && s.text.includes('第二章第一句'))).toBe(true);
    expect(viewRef.current!.renderer?.getContents?.()[0]?.index).toBe(1);

    const firstCh2 = sentences.find((s) => s.sectionIndex === 1)!;
    const prevCfi = await viewRef.current!.getTTSPreviousCFI!(firstCh2.cfi);
    expect(prevCfi).toMatch(/^zr:v1:sec=0/);

    // goToFraction moves back to start
    await act(async () => {
      await result.current.goToFraction(0);
    });
    await waitFor(() => {
      expect(host.shadowRoot?.textContent).toContain('第一章 开篇');
    });

    unmount();
    expect(viewRef.current).toBeNull();
  });

  it('restores legacy epubcfi progress to the mapped spine section', async () => {
    vi.spyOn(api, 'getBookManifest').mockResolvedValue(REFLOW_MANIFEST);
    const sectionSpy = vi.spyOn(api, 'getBookSection').mockImplementation(async (_id, idx) => REFLOW_SECTIONS[idx]);

    const containerRef = { current: container };
    const viewRef: { current: ReaderViewHandle | null } = { current: null };

    const { result } = renderHook(() =>
      useServerReader({
        bookId: 'epub-1',
        containerRef,
        viewRef,
        isAuthenticated: true,
        progressLoading: false,
        progress: { cfi: 'epubcfi(/6/4!/4/2/2)', percentage: 60 },
        theme: DEFAULT_READER_THEME,
        getStylesheet: () => '',
        updateProgress: vi.fn(),
        bindReaderDocument: vi.fn(),
      }),
    );

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(sectionSpy).toHaveBeenCalledWith('epub-1', 1, expect.any(AbortSignal));
    const host = container.querySelector('[data-zr-reader="reflow"]');
    expect(host?.shadowRoot?.textContent).toContain('第二章 续篇');
  });

  it('mounts paged PDF stage, disables TTS, renders image + text layer, and navigates pages', async () => {
    vi.spyOn(api, 'getBookManifest').mockResolvedValue(PDF_MANIFEST);
    const textSpy = vi.spyOn(api, 'getBookPDFPageText').mockImplementation(async (_id, page) => PDF_TEXTS[page]);

    const containerRef = { current: container };
    const viewRef: { current: ReaderViewHandle | null } = { current: null };
    const updateProgress = vi.fn();

    const { result, rerender } = renderHook(
      ({ theme }: { theme: ReaderTheme }) =>
        useServerReader({
          bookId: 'pdf-1',
          containerRef,
          viewRef,
          isAuthenticated: true,
          progressLoading: false,
          progress: null,
          theme,
          getStylesheet: () => '',
          updateProgress,
          bindReaderDocument: vi.fn(),
        }),
      { initialProps: { theme: DEFAULT_READER_THEME } },
    );

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.renderMode).toBe('paged');
    expect(result.current.isTtsSupported).toBe(false);
    expect(viewRef.current?.getTTSSentences).toBeUndefined();

    const host = container.querySelector('[data-zr-reader="paged"]') as HTMLElement;
    expect(host).toBeTruthy();
    await waitFor(() => {
      expect(host.textContent).toContain('Hello PDF Page 1');
    });
    expect(host.querySelector('img')?.getAttribute('src')).toContain('/api/books/pdf-1/pages/0/image');

    await act(async () => {
      await viewRef.current?.next?.();
    });
    await waitFor(() => {
      expect(host.textContent).toContain('Hello PDF Page 2');
    });
    expect(textSpy).toHaveBeenCalledWith('pdf-1', 1);
    expect(updateProgress).not.toHaveBeenCalled();
    act(() => {
      host.querySelector('img')!.dispatchEvent(new Event('load'));
    });
    expect(updateProgress).toHaveBeenCalledWith('zr:v1:page=1', 100);

    // Switching to scrolled flow mounts slots without crashing
    rerender({ theme: { ...DEFAULT_READER_THEME, flow: 'scrolled' } });
    expect(host.querySelectorAll('[data-page-index]').length).toBe(2);
  });

  it('surfaces manifest errors cleanly', async () => {
    vi.spyOn(api, 'getBookManifest').mockRejectedValue(new Error('书籍解析失败'));
    const containerRef = { current: container };
    const viewRef: { current: ReaderViewHandle | null } = { current: null };

    const { result } = renderHook(() =>
      useServerReader({
        bookId: 'bad-book',
        containerRef,
        viewRef,
        isAuthenticated: true,
        progressLoading: false,
        progress: null,
        theme: DEFAULT_READER_THEME,
        getStylesheet: () => '',
        updateProgress: vi.fn(),
        bindReaderDocument: vi.fn(),
      }),
    );

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBe('书籍解析失败');
  });
});
