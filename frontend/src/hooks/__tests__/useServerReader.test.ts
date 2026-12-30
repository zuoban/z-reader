import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useServerReader } from '@/hooks/useServerReader';
import * as metrics from '@/lib/client-metrics';
import { useProgress } from '@/hooks/useProgress';
import type { Progress } from '@/lib/api';
import { DEFAULT_READER_THEME, type ReaderTheme } from '@/hooks/useReaderTheme';
import { api } from '@/lib/api';
import { TTS_CHUNK_SECONDS, TTSSpeechBuffer } from '@/lib/tts-batch';
import { deferred } from '@/test/deferred';
import type {
  BookManifest,
  ReaderViewHandle,
  RenderedPDFPageText,
  RenderedSection,
} from '@/lib/types';

const REFLOW_MANIFEST: BookManifest = {
  book_id: 'epub-1',
  content_hash: 'epub-hash',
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

    await waitFor(() => expect(result.current.loading).toBe(false), { timeout: 4000 });
    expect(result.current.error).toBeNull();
    expect(result.current.bookTitle).toBe('Server EPUB');
    expect(result.current.bookAuthor).toBe('Test Author');
    expect(result.current.renderMode).toBe('reflow');
    expect(result.current.isTtsSupported).toBe(true);
    expect(manifestSpy).toHaveBeenCalledWith('epub-1', expect.any(AbortSignal));
    expect(sectionSpy).toHaveBeenCalledWith('epub-1', 0, expect.any(AbortSignal), 'epub-hash');
    // Adjacent chapter 1 prefetched in background
    await waitFor(() => expect(sectionSpy).toHaveBeenCalledWith('epub-1', 1, expect.any(AbortSignal), 'epub-hash'));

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

    const speech = viewRef.current!.getTTSSentences!('zr:v1:sec=1')[Symbol.asyncIterator]();
    const first = await speech.next();
    expect(first.value?.sectionIndex).toBe(1);

    // Moving the reader does not replace the section that an active speech iterator reads.
    await act(async () => {
      await result.current.goToFraction(0);
    });
    await waitFor(() => {
      expect(host.shadowRoot?.textContent).toContain('第一章 开篇');
    });
    const remaining = [];
    for (let next = await speech.next(); !next.done; next = await speech.next()) {
      remaining.push(next.value.cfi);
    }
    expect(remaining).toEqual(sentences.filter(s => s.sectionIndex === 1).slice(1).map(s => s.cfi));
    expect(remaining.length).toBeGreaterThan(0);

    unmount();
    expect(viewRef.current).toBeNull();
  });

  it('uses underline highlights for renderer TTS sync and keeps boxes for range locator jumps', async () => {
    vi.spyOn(api, 'getBookManifest').mockResolvedValue(REFLOW_MANIFEST);
    vi.spyOn(api, 'getBookSection').mockImplementation(async (_id, idx) => REFLOW_SECTIONS[idx]);
    const containerRef = { current: container };
    const viewRef: { current: ReaderViewHandle | null } = { current: null };
    const getStylesheet = () => '';
    const updateProgress = vi.fn();
    const bindReaderDocument = () => () => {};
    const onInternalJump = vi.fn();
    const { result, unmount } = renderHook(() => useServerReader({
      bookId: 'epub-1', containerRef, viewRef, isAuthenticated: true,
      progressLoading: false, progress: null, theme: DEFAULT_READER_THEME,
      getStylesheet, updateProgress, bindReaderDocument, onInternalJump,
    }));
    await waitFor(() => expect(result.current.loading).toBe(false), { timeout: 4000 });

    const host = container.querySelector('[data-zr-reader="reflow"]') as HTMLElement;
    const layer = host.shadowRoot!.querySelector<HTMLElement>('.zr-highlight-layer')!;
    const rangeLocator = 'zr:v1:sec=0&blk=1&off=0&eblk=1&eoff=5';
    const resolved = viewRef.current!.resolveCFI!(rangeLocator);
    const content = viewRef.current!.renderer!.getContents!()[0];
    const range = resolved.anchor(content.doc, content.root)!;
    const rects = [new DOMRect(10, 40, 60, 20)] as unknown as DOMRectList;
    const originalGetClientRects = Object.getOwnPropertyDescriptor(
      Range.prototype,
      'getClientRects',
    );
    Object.defineProperty(Range.prototype, 'getClientRects', {
      configurable: true,
      value: () => rects,
    });
    try {
      act(() => {
        viewRef.current!.renderer!.scrollToAnchor!(range, true);
      });
      expect(layer.querySelectorAll('.zr-highlight-underline')).toHaveLength(1);
      expect(layer.querySelectorAll('.zr-highlight-box')).toHaveLength(0);

      await act(async () => {
        await viewRef.current!.goTo!(rangeLocator);
      });
      expect(layer.querySelectorAll('.zr-highlight-box')).toHaveLength(1);
      expect(layer.querySelectorAll('.zr-highlight-underline')).toHaveLength(0);
    } finally {
      if (originalGetClientRects) {
        Object.defineProperty(Range.prototype, 'getClientRects', originalGetClientRects);
      } else {
        Reflect.deleteProperty(Range.prototype, 'getClientRects');
      }
    }

    unmount();
  });

  it('retries the same chapter on the active speech iterator after a failed section request', async () => {
    vi.spyOn(api, 'getBookManifest').mockResolvedValue(REFLOW_MANIFEST);
    const firstRequest = deferred<RenderedSection>();
    let chapterRequests = 0;
    vi.spyOn(api, 'getBookSection').mockImplementation(async (_id, index) => {
      if (index === 1 && ++chapterRequests === 1) return firstRequest.promise;
      return REFLOW_SECTIONS[index];
    });
    const viewRef: { current: ReaderViewHandle | null } = { current: null };
    const { result } = renderHook(() => useServerReader({
      bookId: 'epub-1', containerRef: { current: container }, viewRef, isAuthenticated: true,
      progressLoading: false, progress: null, theme: DEFAULT_READER_THEME,
      getStylesheet: () => '', updateProgress: vi.fn(), bindReaderDocument: () => () => {},
      onInternalJump: vi.fn(),
    }));
    await waitFor(() => expect(result.current.loading).toBe(false), { timeout: 4000 });
    const speech = viewRef.current!.getTTSSentences!('zr:v1:sec=1')[Symbol.asyncIterator]();
    const failed = expect(speech.next()).rejects.toThrow('section unavailable');
    firstRequest.reject(new Error('section unavailable'));
    await failed;
    expect(await speech.next()).toMatchObject({ done: false, value: { sectionIndex: 1 } });
    expect(chapterRequests).toBe(2);
    expect(viewRef.current?.renderer?.getContents?.()[0]?.index).toBe(0);
  });

  it('combines cached chapters in a speech chunk without waiting for an uncached chapter', async () => {
    vi.spyOn(api, 'getBookManifest').mockResolvedValue({ ...REFLOW_MANIFEST,
      sections: [...REFLOW_MANIFEST.sections, {
        index: 2, id: 'ch3', label: '第三章', weight: 100, linear: true, start_frac: 2 / 3, end_frac: 1,
      }],
    });
    const thirdChapter = deferred<RenderedSection>();
    const sectionRequests = vi.spyOn(api, 'getBookSection').mockImplementation(async (_id, index) =>
      index === 2 ? thirdChapter.promise : REFLOW_SECTIONS[index]);
    const viewRef: { current: ReaderViewHandle | null } = { current: null };
    const { result } = renderHook(() => useServerReader({
      bookId: 'epub-1', containerRef: { current: container }, viewRef, isAuthenticated: true,
      progressLoading: false, progress: null, theme: DEFAULT_READER_THEME,
      getStylesheet: () => '', updateProgress: vi.fn(), bindReaderDocument: () => () => {},
      onInternalJump: vi.fn(),
    }));
    await waitFor(() => expect(result.current.loading).toBe(false), { timeout: 4000 });
    const getSentences = viewRef.current!.getTTSSentences!;
    const adjacent = getSentences('zr:v1:sec=1')[Symbol.asyncIterator]();
    await adjacent.next();
    await adjacent.return?.();
    const buffer = new TTSSpeechBuffer(getSentences('zr:v1:sec=0'));
    const settings = { voiceName: 'zh-CN-XiaoxiaoNeural', rate: 0, highlightMode: 'word' } as const;
    const section = { index: 2, html: '<p data-zr-block="0">第三章正文。</p>',
      css: '', block_count: 1, char_count: 6 };
    try {
      const first = buffer.chunk(0, TTS_CHUNK_SECONDS, settings);
      let ssml: string | undefined;
      void first.then(chunk => { ssml = chunk?.ssml; });
      await waitFor(() => expect(ssml).toContain('第二章第一句'));
      expect(ssml).toContain('Hello Server Reader');
      expect(sectionRequests.mock.calls.some(([, index]) => index === 2)).toBe(false);

      const next = buffer.chunk((await first)!.endIndex + 1, TTS_CHUNK_SECONDS, settings);
      await waitFor(() => expect(sectionRequests.mock.calls.some(([, index]) => index === 2)).toBe(true));
      thirdChapter.resolve(section);
      expect((await next)?.ssml).toContain('第三章正文。');
      expect(viewRef.current?.renderer?.getContents?.()[0]?.index).toBe(0);
    } finally {
      thirdChapter.resolve(section);
      buffer.dispose();
    }
  });

  it.each([
    [500, 'epub', false], [2000, 'epub', false], [5000, 'epub', false],
    [2000, 'pdf', false], [5000, 'epub', true], [2000, 'pdf', true],
  ] as const)('handles a %ims %s progress load with early navigation=%s', async (delay, format, move) => {
    const pdf = format === 'pdf';
    const manifest = pdf ? PDF_MANIFEST : REFLOW_MANIFEST;
    const containerRef = { current: container };
    const viewRef: { current: ReaderViewHandle | null } = { current: null };
    const remote: Progress = {
      book_id: manifest.book_id, user_id: 'reader', percentage: move ? 10 : 60,
      cfi: `zr:v1:${pdf ? 'page' : 'sec'}=${move ? 0 : 1}`,
      updated_at: '2026-01-01T10:00:00.123456789Z',
    };
    const getStylesheet = () => '';
    const bindReaderDocument = () => undefined;
    localStorage.clear();
    vi.spyOn(api, 'getBookManifest').mockResolvedValue(manifest);
    vi.spyOn(api, 'getBookSection').mockImplementation(async (_, i) => REFLOW_SECTIONS[i]);
    vi.spyOn(api, 'getBookPDFPageText').mockImplementation(async (_, i) => PDF_TEXTS[i]);
    vi.spyOn(HTMLImageElement.prototype, 'src', 'set').mockImplementation(function (
      this: HTMLImageElement,
    ) {
      queueMicrotask(() => this.dispatchEvent(new Event('load')));
    });
    vi.spyOn(api, 'getProgress').mockImplementation(() => {
      const load = deferred<Progress>();
      setTimeout(() => load.resolve(remote), delay);
      return load.promise;
    });
    const save = vi.spyOn(api, 'saveProgress').mockResolvedValue(remote);
    await Promise.all([import('@/hooks/reader/reflowStage'), import('@/hooks/reader/pagedStage')]);
    vi.useFakeTimers();
    const reader = renderHook(() => {
      const sync = useProgress({ bookId: manifest.book_id });
      const view = useServerReader({
        bookId: manifest.book_id, containerRef, viewRef, isAuthenticated: true,
        progressLoading: sync.isLoading, progress: sync.progress,
        emptyProgressConfirmed: sync.emptyProgressConfirmed,
        getStylesheet, theme: DEFAULT_READER_THEME, updateProgress: sync.updateProgress,
        bindReaderDocument,
      });
      return { view, sync };
    });
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });
      expect(reader.result.current.view.loading).toBe(true);
      if (pdf) expect(api.getBookSection).not.toHaveBeenCalled();
      else expect(api.getBookSection).toHaveBeenCalledTimes(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(310); });
      expect(reader.result.current.view.loading).toBe(false);
      expect(reader.result.current.view.currentCFI).toContain(pdf ? 'page=0' : 'sec=0');
      expect(reader.result.current.sync.progress).toBeNull();
      if (move) await act(async () => { await viewRef.current?.next?.(); });
      await act(async () => { await vi.advanceTimersByTimeAsync(delay); });
      await act(async () => { await vi.advanceTimersByTimeAsync(7000); });
      expect(reader.result.current.view.currentCFI).toContain(pdf ? 'page=1' : 'sec=1');
      if (move) expect(reader.result.current.sync.conflict?.remote).toMatchObject(remote);
      else expect(reader.result.current.sync.progress?.percentage).toBe(60);
      act(() => { window.dispatchEvent(new Event('pagehide')); });
      expect(save).not.toHaveBeenCalled();
    } finally {
      reader.unmount();
      vi.useRealTimers();
      localStorage.clear();
    }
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

    await waitFor(() => expect(result.current.loading).toBe(false), { timeout: 4000 });
    expect(sectionSpy).toHaveBeenCalledWith('epub-1', 1, expect.any(AbortSignal), 'epub-hash');
    const host = container.querySelector('[data-zr-reader="reflow"]');
    expect(host?.shadowRoot?.textContent).toContain('第二章 续篇');
  });

  it('mounts paged PDF stage, disables TTS, renders image + text layer, and navigates pages', async () => {
    vi.spyOn(api, 'getBookManifest').mockResolvedValue(PDF_MANIFEST);
    const textSpy = vi.spyOn(api, 'getBookPDFPageText').mockImplementation(async (_id, page) => PDF_TEXTS[page]);
    const imageSrc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src')!.set!;
    const imageRequests: HTMLImageElement[] = [];
    vi.spyOn(HTMLImageElement.prototype, 'src', 'set').mockImplementation(function (
      this: HTMLImageElement, src: string,
    ) {
      imageSrc.call(this, src);
      if (!this.isConnected && this.onload) imageRequests.push(this);
    });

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

    await waitFor(() => expect(imageRequests).toHaveLength(1));
    expect(result.current.loading).toBe(true);
    act(() => imageRequests[0].dispatchEvent(new Event('error')));
    await waitFor(() => expect(result.current.error).toBe('第 1 页加载失败'));
    expect(viewRef.current).toBeNull();
    expect(updateProgress).not.toHaveBeenCalled();
    act(() => result.current.retry?.());
    await waitFor(() => expect(imageRequests).toHaveLength(2));
    act(() => imageRequests[1].dispatchEvent(new Event('load')));
    await waitFor(() => expect(result.current.loading).toBe(false), { timeout: 4000 });
    expect(result.current.error).toBeNull();
    expect(result.current.renderMode).toBe('paged');
    expect(result.current.isTtsSupported).toBe(false);
    expect(viewRef.current?.getTTSSentences).toBeUndefined();

    const host = container.querySelector('[data-zr-reader="paged"]') as HTMLElement;
    expect(host).toBeTruthy();
    await waitFor(() => {
      expect(host.textContent).toContain('Hello PDF Page 1');
    });
    expect(host.querySelector('img')?.getAttribute('src')).toContain('/api/books/pdf-1/pages/0/image');

    updateProgress.mockClear();
    const goToPageTwo = () => viewRef.current!.goTo!(
      'zr:v1:page=1&blk=0', new AbortController().signal,
    );
    const pending = goToPageTwo();
    const failed = expect(pending).rejects.toThrow('第 2 页加载失败');
    await waitFor(() => expect(imageRequests).toHaveLength(3));
    expect(host.querySelector('[data-page-index]')).toHaveAttribute('data-page-index', '0');
    act(() => imageRequests[2].dispatchEvent(new Event('error')));
    await failed;
    expect(updateProgress).not.toHaveBeenCalled();
    expect(host.textContent).toContain('Hello PDF Page 1');

    const retry = goToPageTwo();
    await waitFor(() => expect(imageRequests).toHaveLength(4));
    await act(async () => {
      imageRequests[3].dispatchEvent(new Event('load'));
      await retry;
    });
    expect(host.textContent).toContain('Hello PDF Page 2');
    expect(textSpy).toHaveBeenCalledWith('pdf-1', 1, expect.any(AbortSignal));
    expect(updateProgress).toHaveBeenCalledWith('zr:v1:page=1', 100);

    // Switching to scrolled flow mounts slots without crashing
    rerender({ theme: { ...DEFAULT_READER_THEME, flow: 'scrolled' } });
    expect(host.querySelectorAll('[data-page-index]').length).toBe(2);
  });

  it('clears a temporary manifest failure on retry', async () => {
    const reports = vi.spyOn(metrics, 'reportClientMetric');
    const manifestSpy = vi.spyOn(api, 'getBookManifest')
      .mockRejectedValueOnce(new Error('书籍解析失败'))
      .mockResolvedValue(REFLOW_MANIFEST);
    vi.spyOn(api, 'getBookSection').mockImplementation(async (_id, idx) => REFLOW_SECTIONS[idx]);
    const containerRef = { current: container };
    const viewRef: { current: ReaderViewHandle | null } = { current: null };

    const { result } = renderHook(() =>
      useServerReader({
        bookId: 'epub-1',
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

    await waitFor(() => expect(result.current.loading).toBe(false), { timeout: 4000 });
    expect(result.current.error).toBe('书籍解析失败');
    expect(manifestSpy.mock.calls[0][1]?.aborted).toBe(true);
    expect(viewRef.current).toBeNull();

    act(() => result.current.retry?.());
    expect(result.current.error).toBeNull();
    await waitFor(() => expect(result.current.loading).toBe(false), { timeout: 4000 });
    expect(result.current.error).toBeNull();
    expect(viewRef.current).not.toBeNull();
    expect(manifestSpy).toHaveBeenNthCalledWith(2, 'epub-1', expect.any(AbortSignal));
    expect(reports.mock.calls).toEqual([[{ reader_open: false }], [{ reader_open: true }]]);
  });

  it('keeps renderMode null until manifest resolves and tracks PDF text reflow toggles', async () => {
    const manifestGate = deferred<BookManifest>();
    const sectionGate = deferred<RenderedSection>();
    vi.spyOn(api, 'getBookManifest').mockReturnValueOnce(manifestGate.promise);
    vi.spyOn(api, 'getBookSection').mockReturnValueOnce(sectionGate.promise);

    const containerRef = { current: container };
    const viewRef: { current: ReaderViewHandle | null } = { current: null };
    const epub = renderHook(() =>
      useServerReader({
        bookId: 'epub-1',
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

    expect(epub.result.current.renderMode).toBeNull();
    expect(epub.result.current.isTtsSupported).toBe(false);
    expect(epub.result.current.pdfTextMode).toBe(false);

    manifestGate.resolve(REFLOW_MANIFEST);
    await waitFor(() => expect(epub.result.current.renderMode).toBe('reflow'));
    expect(epub.result.current.isTtsSupported).toBe(true);
    expect(epub.result.current.loading).toBe(true);

    sectionGate.resolve(REFLOW_SECTIONS[0]);
    await waitFor(() => expect(epub.result.current.loading).toBe(false));
    epub.unmount();

    const pdfManifestGate = deferred<BookManifest>();
    vi.spyOn(api, 'getBookManifest').mockReturnValueOnce(pdfManifestGate.promise);
    vi.spyOn(api, 'getBookPDFPageText').mockImplementation(async (_id, page) => PDF_TEXTS[page]);
    vi.spyOn(HTMLImageElement.prototype, 'src', 'set').mockImplementation(function (
      this: HTMLImageElement,
    ) {
      queueMicrotask(() => this.dispatchEvent(new Event('load')));
    });

    const pdf = renderHook(() =>
      useServerReader({
        bookId: 'pdf-1',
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

    expect(pdf.result.current.renderMode).toBeNull();
    expect(pdf.result.current.pdfTextMode).toBe(false);

    pdfManifestGate.resolve(PDF_MANIFEST);
    await waitFor(() => expect(pdf.result.current.loading).toBe(false));
    expect(pdf.result.current.renderMode).toBe('paged');
    expect(pdf.result.current.isTtsSupported).toBe(false);
    expect(pdf.result.current.pdfTextMode).toBe(false);

    const textModeBtn = container.querySelector<HTMLButtonElement>('.zr-pdf-text-mode')!;
    expect(textModeBtn).toBeTruthy();
    act(() => textModeBtn.click());
    expect(pdf.result.current.pdfTextMode).toBe(true);
    act(() => textModeBtn.click());
    expect(pdf.result.current.pdfTextMode).toBe(false);

    pdf.unmount();

    const cbzManifest: BookManifest = {
      ...PDF_MANIFEST,
      book_id: 'cbz-1',
      format: 'cbz',
      title: 'Server Comic',
    };
    vi.spyOn(api, 'getBookManifest').mockResolvedValueOnce(cbzManifest);
    const cbz = renderHook(() =>
      useServerReader({
        bookId: 'cbz-1',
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

    await waitFor(() => expect(cbz.result.current.loading).toBe(false));
    expect(cbz.result.current.renderMode).toBe('paged');
    expect(cbz.result.current.isComic).toBe(true);
    expect(cbz.result.current.isTtsSupported).toBe(false);
    expect(cbz.result.current.pdfTextMode).toBe(false);
    cbz.unmount();
  });

  it('overrides stale shelf section prediction when authoritative server progress moved to another chapter', async () => {
    const remoteProgress: Progress = {
      book_id: 'epub-stale',
      user_id: 'reader',
      cfi: 'zr:v1:sec=1&blk=0&off=0',
      percentage: 60,
      updated_at: '2026-06-02T00:00:00Z',
    };
    const manifest: BookManifest = { ...REFLOW_MANIFEST, book_id: 'epub-stale' };
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.startsWith('/api/progress?')) {
        return Response.json([
          { ...remoteProgress, cfi: 'zr:v1:sec=0&blk=0&off=0', percentage: 10 },
        ]);
      }
      if (url === '/api/books/epub-stale/manifest') return Response.json(manifest);
      if (url === '/api/progress/epub-stale') return Response.json(remoteProgress);
      if (url === '/api/books/epub-stale/sections/0') return Response.json(REFLOW_SECTIONS[0]);
      if (url === '/api/books/epub-stale/sections/1') return Response.json(REFLOW_SECTIONS[1]);
      return Response.json({});
    });
    const prevFetch = globalThis.fetch;
    globalThis.fetch = fetchMock;
    try {
      // Shelf loaded stale progress at section 0 and prefetched section 0 on click.
      await api.listProgress({ bookIds: ['epub-stale'] });
      api.prefetchReader('epub-stale', {
        id: 'epub-stale',
        user_id: 'reader',
        title: 'Server EPUB',
        author: 'Test Author',
        filename: 'stale.epub',
        format: 'epub',
        size: 100,
        content_hash: 'epub-hash',
        created_at: '2026-06-01T00:00:00Z',
        last_read_at: '2026-06-01T00:00:00Z',
      });

      const containerRef = { current: container };
      const viewRef: { current: ReaderViewHandle | null } = { current: null };
      const { result, unmount } = renderHook(() => {
        const sync = useProgress({ bookId: 'epub-stale' });
        return useServerReader({
          bookId: 'epub-stale',
          containerRef,
          viewRef,
          isAuthenticated: true,
          progressLoading: sync.isLoading,
          emptyProgressConfirmed: sync.emptyProgressConfirmed,
          progress: sync.progress,
          theme: DEFAULT_READER_THEME,
          getStylesheet: () => '',
          updateProgress: sync.updateProgress,
          bindReaderDocument: () => () => {},
        });
      });

      await waitFor(() => expect(result.current.loading).toBe(false), { timeout: 4000 });
      const host = container.querySelector('[data-zr-reader="reflow"]');
      expect(host?.shadowRoot?.textContent).toContain('第二章 续篇');
      expect(result.current.currentCFI).toMatch(/^zr:v1:sec=1/);
      unmount();
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it('opens directly to initialLocator without fetching chapter 0 and captures jump-back origin', async () => {
    vi.spyOn(api, 'getBookManifest').mockResolvedValue(REFLOW_MANIFEST);
    const sectionSpy = vi.spyOn(api, 'getBookSection').mockImplementation(
      async (_id, idx) => REFLOW_SECTIONS[idx],
    );
    const updateProgress = vi.fn();
    const onInternalJump = vi.fn();
    const containerRef = { current: container };
    const viewRef: { current: ReaderViewHandle | null } = { current: null };

    const { result, unmount } = renderHook(() =>
      useServerReader({
        bookId: 'epub-1',
        containerRef,
        viewRef,
        isAuthenticated: true,
        initialLocator: 'zr:v1:sec=1&blk=1&off=0&eblk=1&eoff=5',
        progressLoading: false,
        progress: {
          cfi: 'zr:v1:sec=0&blk=1&off=0',
          percentage: 10,
          updated_at: '2026-06-01T00:00:00Z',
          remote: true,
        },
        theme: DEFAULT_READER_THEME,
        getStylesheet: () => '',
        updateProgress,
        bindReaderDocument: () => () => {},
        onInternalJump,
      }),
    );

    await waitFor(() => expect(result.current.loading).toBe(false), { timeout: 4000 });
    expect(sectionSpy).toHaveBeenCalledWith('epub-1', 1, expect.any(AbortSignal), 'epub-hash');
    expect(sectionSpy.mock.calls[0]?.[1]).toBe(1);
    const host = container.querySelector('[data-zr-reader="reflow"]');
    expect(host?.shadowRoot?.textContent).toContain('第二章 续篇');
    expect(onInternalJump).toHaveBeenCalledWith({
      cfi: 'zr:v1:sec=0&blk=1&off=0',
      percentage: 10,
      chapter: '第一章',
    });
    expect(updateProgress).toHaveBeenCalledWith(expect.stringMatching(/^zr:v1:sec=1/), expect.any(Number));
    unmount();
  });

  it('restores the saved chapter when the search target cannot be read', async () => {
    vi.spyOn(api, 'getBookManifest').mockResolvedValue(REFLOW_MANIFEST);
    vi.spyOn(api, 'getBookSection').mockImplementation(async (_id, index) => {
      if (index === 1) throw new Error('section unavailable');
      return REFLOW_SECTIONS[index];
    });
    const updateProgress = vi.fn();
    const onInternalJump = vi.fn();
    const containerRef = { current: container };
    const viewRef: { current: ReaderViewHandle | null } = { current: null };
    const { result, unmount } = renderHook(() => useServerReader({
      bookId: 'epub-1', containerRef, viewRef, isAuthenticated: true,
      initialLocator: 'zr:v1:sec=1&blk=1&off=0&eblk=1&eoff=5',
      progressLoading: false,
      progress: {
        cfi: 'zr:v1:sec=0&blk=1&off=0', percentage: 10,
        updated_at: '2026-06-01T00:00:00Z', remote: true,
      },
      theme: DEFAULT_READER_THEME, getStylesheet: () => '', updateProgress,
      bindReaderDocument: () => () => {}, onInternalJump,
    }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.currentCFI).toMatch(/^zr:v1:sec=0/);
    const host = container.querySelector('[data-zr-reader="reflow"]');
    expect(host?.shadowRoot?.textContent).toContain('第一章 开篇');
    expect(onInternalJump).not.toHaveBeenCalled();
    expect(updateProgress).not.toHaveBeenCalled();
    unmount();
  });

  it('keeps initialLocator open without jumping back when remote progress resolves after timeout', async () => {
    const manifest: BookManifest = { ...REFLOW_MANIFEST, book_id: 'epub-search-slow' };
    const remote: Progress = {
      book_id: 'epub-search-slow',
      user_id: 'reader',
      cfi: 'zr:v1:sec=0&blk=1&off=0',
      percentage: 10,
      updated_at: '2026-06-01T10:00:00Z',
    };
    const progressGate = deferred<Progress>();
    vi.spyOn(api, 'getBookManifest').mockResolvedValue(manifest);
    const sectionSpy = vi.spyOn(api, 'getBookSection').mockImplementation(
      async (_id, idx) => REFLOW_SECTIONS[idx],
    );
    vi.spyOn(api, 'getProgress').mockReturnValueOnce(progressGate.promise);
    vi.spyOn(api, 'saveProgress').mockResolvedValue(remote);
    const onInternalJump = vi.fn();
    const containerRef = { current: container };
    const viewRef: { current: ReaderViewHandle | null } = { current: null };
    const getStylesheet = () => '';
    const bindReaderDocument = () => undefined;

    await import('@/hooks/reader/reflowStage');
    vi.useFakeTimers();
    const { result, unmount } = renderHook(() => {
      const sync = useProgress({ bookId: 'epub-search-slow' });
      const view = useServerReader({
        bookId: 'epub-search-slow',
        containerRef,
        viewRef,
        isAuthenticated: true,
        initialLocator: 'zr:v1:sec=1&blk=1&off=0&eblk=1&eoff=5',
        progressLoading: sync.isLoading,
        emptyProgressConfirmed: sync.emptyProgressConfirmed,
        progress: sync.progress,
        theme: DEFAULT_READER_THEME,
        getStylesheet,
        updateProgress: sync.updateProgress,
        bindReaderDocument,
        onInternalJump,
      });
      return { view, sync };
    });
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });
      // Must fetch target section 1 immediately without falling back to chapter 0.
      expect(sectionSpy).toHaveBeenCalledWith('epub-search-slow', 1, expect.any(AbortSignal), 'epub-hash');
      expect(sectionSpy.mock.calls.some(([, idx]) => idx === 0)).toBe(false);

      await act(async () => { await vi.advanceTimersByTimeAsync(350); });
      expect(result.current.view.loading).toBe(false);
      expect(result.current.view.currentCFI).toMatch(/^zr:v1:sec=1/);

      // Slow remote progress resolves later: must NOT yank user back to section 0 or raise conflict.
      await act(async () => {
        progressGate.resolve(remote);
        await Promise.resolve();
      });
      expect(result.current.view.currentCFI).toMatch(/^zr:v1:sec=1/);
      expect(result.current.sync.conflict).toBeNull();
      expect(onInternalJump).toHaveBeenCalledWith({
        cfi: remote.cfi,
        percentage: remote.percentage,
        chapter: '第一章',
      });
    } finally {
      unmount();
      vi.useRealTimers();
    }
  });

  it('deduplicates PDF page text preload and opens paged initialLocator directly', async () => {
    vi.spyOn(api, 'getBookManifest').mockResolvedValue(PDF_MANIFEST);
    const textSpy = vi.spyOn(api, 'getBookPDFPageText').mockImplementation(
      async (_id, page) => PDF_TEXTS[page],
    );
    vi.spyOn(HTMLImageElement.prototype, 'src', 'set').mockImplementation(function (
      this: HTMLImageElement,
    ) {
      queueMicrotask(() => this.dispatchEvent(new Event('load')));
    });

    const containerRef = { current: container };
    const viewRef: { current: ReaderViewHandle | null } = { current: null };
    const { result, unmount } = renderHook(() =>
      useServerReader({
        bookId: 'pdf-1',
        containerRef,
        viewRef,
        isAuthenticated: true,
        initialLocator: 'zr:v1:page=1&blk=0',
        progressLoading: false,
        progress: null,
        theme: DEFAULT_READER_THEME,
        getStylesheet: () => '',
        updateProgress: vi.fn(),
        bindReaderDocument: () => () => {},
      }),
    );

    await waitFor(() => expect(result.current.loading).toBe(false), { timeout: 4000 });
    const host = container.querySelector('[data-zr-reader="paged"]');
    expect(host?.textContent).toContain('Hello PDF Page 2');
    // Page 1 text was prefetched cleanly once without fetching page 0.
    expect(textSpy).toHaveBeenCalledTimes(1);
    expect(textSpy).toHaveBeenCalledWith('pdf-1', 1, expect.any(AbortSignal));
    unmount();
  });

  it('prefetches only [currentIndex + 1] on initial open and scales to +1/+2 and -1/-2 on fast directional turns', async () => {
    const sevenChapterManifest: BookManifest = {
      ...REFLOW_MANIFEST,
      book_id: 'epub-pred',
      content_hash: 'pred-hash',
      total_weight: 700,
      toc: Array.from({ length: 7 }, (_, i) => ({
        label: `第${i + 1}章`,
        href: `zr:v1:sec=${i}`,
        section: i,
      })),
      sections: Array.from({ length: 7 }, (_, i) => ({
        index: i,
        id: `ch${i}`,
        label: `第${i + 1}章`,
        weight: 100,
        linear: true,
        start_frac: i / 7,
        end_frac: (i + 1) / 7,
      })),
    };
    const makeSection = (idx: number): RenderedSection => ({
      index: idx,
      css: '',
      html: `<h1 data-zr-block="0">第${idx + 1}章</h1><p data-zr-block="1">正文 ${idx}</p>`,
      block_count: 2,
      char_count: 16,
    });
    vi.spyOn(api, 'getBookManifest').mockResolvedValue(sevenChapterManifest);
    const sectionSpy = vi.spyOn(api, 'getBookSection').mockImplementation(
      async (_id, idx) => makeSection(idx),
    );
    const updateProgress = vi.fn();
    const containerRef = { current: container };
    const viewRef: { current: ReaderViewHandle | null } = { current: null };

    const { result, unmount } = renderHook(() =>
      useServerReader({
        bookId: 'epub-pred',
        containerRef,
        viewRef,
        isAuthenticated: true,
        progressLoading: false,
        progress: { cfi: 'zr:v1:sec=2&blk=0&off=0', percentage: 30 },
        theme: DEFAULT_READER_THEME,
        getStylesheet: () => '',
        updateProgress,
        bindReaderDocument: () => () => {},
      }),
    );

    await waitFor(() => expect(result.current.loading).toBe(false), { timeout: 4000 });
    // Initial open at sec=2 prefetches ONLY sec=3 (never sec=1 or sec=0)
    await waitFor(() => expect(sectionSpy).toHaveBeenCalledWith('epub-pred', 3, expect.any(AbortSignal), 'pred-hash'));
    expect(sectionSpy.mock.calls.map(([, idx]) => idx)).toEqual([2, 3]);
    expect(updateProgress).not.toHaveBeenCalled();

    // 1st forward turn via next() (sec=2 -> sec=3): normal forward prefetches sec=4 only (not sec=5)
    await act(async () => {
      await viewRef.current!.next!();
    });
    await waitFor(() => expect(sectionSpy).toHaveBeenCalledWith('epub-pred', 4, expect.any(AbortSignal), 'pred-hash'));
    expect(sectionSpy.mock.calls.some(([, idx]) => idx === 5)).toBe(false);

    // 2nd consecutive forward turn via next() within 12s (sec=3 -> sec=4): fast forward prefetches +1 & +2 (sec=5 and sec=6)
    await act(async () => {
      await viewRef.current!.next!();
    });
    await waitFor(() => {
      const requested = sectionSpy.mock.calls.map(([, idx]) => idx);
      expect(requested).toContain(5);
      expect(requested).toContain(6);
    });

    // Two consecutive backward turns via prev() within 12s trigger fast backward (-1, -2 -> sec=1 and sec=0)
    sectionSpy.mockClear();
    await act(async () => {
      await viewRef.current!.prev!();
    });
    await waitFor(() => expect(result.current.currentCFI).toMatch(/^zr:v1:sec=3/));
    await act(async () => {
      await viewRef.current!.prev!();
    });
    await waitFor(() => expect(result.current.currentCFI).toMatch(/^zr:v1:sec=2/));
    await waitFor(() => {
      const requested = sectionSpy.mock.calls.map(([, idx]) => idx);
      expect(requested).toContain(1);
      expect(requested).toContain(0);
    });
    unmount();
  });

  it('does not treat remote progress restore as a user turn and preserves remote cross-device progress', async () => {
    const fiveChapterManifest: BookManifest = {
      ...REFLOW_MANIFEST,
      book_id: 'epub-remote',
      content_hash: 'remote-hash',
      total_weight: 500,
      toc: Array.from({ length: 5 }, (_, i) => ({
        label: `第${i + 1}章`,
        href: `zr:v1:sec=${i}`,
        section: i,
      })),
      sections: Array.from({ length: 5 }, (_, i) => ({
        index: i,
        id: `r${i}`,
        label: `第${i + 1}章`,
        weight: 100,
        linear: true,
        start_frac: i / 5,
        end_frac: (i + 1) / 5,
      })),
    };
    const makeSection = (idx: number): RenderedSection => ({
      index: idx,
      css: '',
      html: `<h1 data-zr-block="0">第${idx + 1}章</h1><p data-zr-block="1">远端 ${idx}</p>`,
      block_count: 2,
      char_count: 12,
    });
    vi.spyOn(api, 'getBookManifest').mockResolvedValue(fiveChapterManifest);
    const sectionSpy = vi.spyOn(api, 'getBookSection').mockImplementation(
      async (_id, idx) => makeSection(idx),
    );
    const updateProgress = vi.fn();
    const containerRef = { current: container };
    const viewRef: { current: ReaderViewHandle | null } = { current: null };

    const { result, rerender, unmount } = renderHook(
      ({ progress }: { progress: { cfi?: string; percentage: number; updated_at?: string; remote?: boolean } | null }) =>
        useServerReader({
          bookId: 'epub-remote',
          containerRef,
          viewRef,
          isAuthenticated: true,
          progressLoading: false,
          progress,
          theme: DEFAULT_READER_THEME,
          getStylesheet: () => '',
          updateProgress,
          bindReaderDocument: () => () => {},
        }),
      { initialProps: { progress: null as { cfi?: string; percentage: number; updated_at?: string; remote?: boolean } | null } },
    );

    await waitFor(() => expect(result.current.loading).toBe(false), { timeout: 4000 });
    await waitFor(() => expect(sectionSpy).toHaveBeenCalledWith('epub-remote', 1, expect.any(AbortSignal), 'remote-hash'));
    sectionSpy.mockClear();

    // Remote restore jumps to sec=3 -> must NOT record a user turn, so ONLY sec=4 is prefetched (not sec=2)
    rerender({
      progress: {
        cfi: 'zr:v1:sec=3&blk=0&off=0',
        percentage: 65,
        updated_at: '2026-06-05T12:00:00Z',
        remote: true,
      },
    });
    await waitFor(() => expect(result.current.currentCFI).toMatch(/^zr:v1:sec=3/));
    await waitFor(() => expect(sectionSpy).toHaveBeenCalledWith('epub-remote', 4, expect.any(AbortSignal), 'remote-hash'));
    expect(sectionSpy.mock.calls.map(([, idx]) => idx)).toEqual([3, 4]);
    expect(updateProgress).not.toHaveBeenCalled();
    unmount();
  });

  it('suppresses speculative section prefetch on saveData or 2g networks and never overwrites cross-device progress on remote restore', async () => {
    const fourChapterManifest: BookManifest = {
      ...REFLOW_MANIFEST,
      book_id: 'epub-constrained',
      content_hash: 'c-hash',
      total_weight: 400,
      toc: Array.from({ length: 4 }, (_, i) => ({
        label: `第${i + 1}章`,
        href: `zr:v1:sec=${i}`,
        section: i,
      })),
      sections: Array.from({ length: 4 }, (_, i) => ({
        index: i,
        id: `c${i}`,
        label: `第${i + 1}章`,
        weight: 100,
        linear: true,
        start_frac: i / 4,
        end_frac: (i + 1) / 4,
      })),
    };
    const makeSection = (idx: number): RenderedSection => ({
      index: idx,
      css: '',
      html: `<h1 data-zr-block="0">第${idx + 1}章</h1><p data-zr-block="1">内容 ${idx}</p>`,
      block_count: 2,
      char_count: 12,
    });
    const originalConnDesc = Object.getOwnPropertyDescriptor(navigator, 'connection');
    Object.defineProperty(navigator, 'connection', {
      configurable: true,
      value: { saveData: true, effectiveType: '2g' },
    });
    vi.spyOn(api, 'getBookManifest').mockResolvedValue(fourChapterManifest);
    const sectionSpy = vi.spyOn(api, 'getBookSection').mockImplementation(
      async (_id, idx) => makeSection(idx),
    );
    const updateProgress = vi.fn();
    const containerRef = { current: container };
    const viewRef: { current: ReaderViewHandle | null } = { current: null };

    try {
      const { result, rerender, unmount } = renderHook(
        ({ progress }: { progress: { cfi?: string; percentage: number; updated_at?: string; remote?: boolean } | null }) =>
          useServerReader({
            bookId: 'epub-constrained',
            containerRef,
            viewRef,
            isAuthenticated: true,
            progressLoading: false,
            progress,
            theme: DEFAULT_READER_THEME,
            getStylesheet: () => '',
            updateProgress,
            bindReaderDocument: () => () => {},
          }),
        { initialProps: { progress: null as { cfi?: string; percentage: number; updated_at?: string; remote?: boolean } | null } },
      );

      await waitFor(() => expect(result.current.loading).toBe(false), { timeout: 4000 });
      // Allow two rAFs to flush
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      // Only active section 0 fetched; speculative section 1 is suppressed on saveData/2g
      expect(sectionSpy.mock.calls.map(([, idx]) => idx)).toEqual([0]);

      // Remote progress restores to section 2 without overwriting remote progress or prefetching speculatively
      rerender({
        progress: {
          cfi: 'zr:v1:sec=2&blk=0&off=0',
          percentage: 55,
          updated_at: '2026-06-05T12:00:00Z',
          remote: true,
        },
      });
      await waitFor(() => expect(result.current.currentCFI).toMatch(/^zr:v1:sec=2/));
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      expect(sectionSpy.mock.calls.map(([, idx]) => idx)).toEqual([0, 2]);
      expect(updateProgress).not.toHaveBeenCalled();
      unmount();
    } finally {
      if (originalConnDesc) {
        Object.defineProperty(navigator, 'connection', originalConnDesc);
      } else {
        Reflect.deleteProperty(navigator, 'connection');
      }
    }
  });
});
