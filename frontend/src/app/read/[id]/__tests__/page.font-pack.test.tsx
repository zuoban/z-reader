import { MemoryRouter, Route, Routes } from 'react-router';
import { act, fireEvent, render, screen, waitFor } from '@/test/render';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ReadPage from '@/app/read/[id]/page';
import { api } from '@/lib/api';
import * as readerFontPacks from '@/lib/reader-font-packs';
import { deferred } from '@/test/deferred';
import type { BookManifest, RenderedPDFPageText, RenderedSection } from '@/lib/types';

const mockAuth = {
  isLoading: false,
  isAuthenticated: true,
  isOffline: false,
  ttsProvider: 'disabled' as const,
  checkAuth: vi.fn().mockResolvedValue('authenticated'),
};

vi.mock('@/hooks/useAuth', () => ({
  useAuth: () => mockAuth,
}));

vi.mock('@/hooks/useProgress', () => ({
  useProgress: () => ({
    progress: null,
    isLoading: false,
    emptyProgressConfirmed: true,
    syncStatus: 'idle',
    conflict: null,
    resolveConflict: vi.fn(),
    updateProgress: vi.fn(),
    saveNow: vi.fn(),
  }),
}));

vi.mock('@/hooks/useReaderBookmarks', () => ({
  useReaderBookmarks: () => ({
    bookmarks: [],
    isSavingBookmark: false,
    handleCreateBookmark: vi.fn(),
    handleCreateAnnotation: vi.fn(),
    handleDeleteBookmark: vi.fn(),
    handleUpdateBookmarkNote: vi.fn(),
  }),
}));

vi.mock('@/hooks/useReadingStats', () => ({
  useReadingStats: vi.fn(),
}));

vi.mock('@/lib/offline-books', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/offline-books')>()),
  getOfflineBook: vi.fn(() => undefined),
}));

const EPUB_MANIFEST: BookManifest = {
  book_id: 'epub-1',
  content_hash: 'epub-hash',
  format: 'epub',
  mode: 'reflow',
  title: 'Sample EPUB',
  author: 'Author',
  language: 'zh-CN',
  dir: 'ltr',
  total_weight: 100,
  toc: [{ label: 'Ch 1', href: 'zr:v1:sec=0', section: 0 }],
  sections: [
    { index: 0, id: 'ch1', label: 'Ch 1', weight: 100, linear: true, start_frac: 0, end_frac: 1 },
  ],
};

const EPUB_SECTION: RenderedSection = {
  index: 0,
  css: '',
  html: '<p data-zr-block="0">正文第一段</p>',
  block_count: 1,
  char_count: 5,
};

const PDF_MANIFEST: BookManifest = {
  book_id: 'pdf-1',
  format: 'pdf',
  mode: 'paged',
  title: 'Sample PDF',
  author: 'PDF Author',
  total_weight: 1,
  toc: [{ label: 'Page 1', href: 'zr:v1:page=0', section: 0 }],
  sections: [
    { index: 0, id: 'p0', label: 'Page 1', weight: 1, linear: true, start_frac: 0, end_frac: 1, width: 612, height: 792 },
  ],
};

const CBZ_MANIFEST: BookManifest = {
  book_id: 'cbz-1',
  format: 'cbz',
  mode: 'paged',
  title: 'Sample Comic',
  author: 'Artist',
  total_weight: 1,
  toc: [{ label: 'Page 1', href: 'zr:v1:page=0', section: 0 }],
  sections: [
    { index: 0, id: 'p0', label: 'Page 1', weight: 1, linear: true, start_frac: 0, end_frac: 1, width: 800, height: 1200 },
  ],
};

const PDF_PAGE_TEXT: RenderedPDFPageText = {
  page: 0,
  width: 612,
  height: 792,
  spans: [{ index: 0, left: 0.1, top: 0.1, width: 0.4, height: 0.04, text: 'Hello PDF Page 1' }],
};

function renderReadPage(bookId: string) {
  return render(
    <MemoryRouter initialEntries={[`/read/${bookId}`]}>
      <Routes>
        <Route path="/read/:id" element={<ReadPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('ReadPage on-demand font pack loading', () => {
  let ensureFontPackSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    localStorage.clear();
    mockAuth.isLoading = false;
    mockAuth.isAuthenticated = true;
    mockAuth.isOffline = false;
    ensureFontPackSpy = vi
      .spyOn(readerFontPacks, 'ensureReaderFontPack')
      .mockResolvedValue(undefined);
    vi.spyOn(HTMLImageElement.prototype, 'src', 'set').mockImplementation(function (
      this: HTMLImageElement,
    ) {
      queueMicrotask(() => this.dispatchEvent(new Event('load')));
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('does not load font packs while manifest is pending, and loads once reflow manifest confirms', async () => {
    const manifestGate = deferred<BookManifest>();
    const sectionGate = deferred<RenderedSection>();
    vi.spyOn(api, 'getBookManifest').mockReturnValueOnce(manifestGate.promise);
    vi.spyOn(api, 'getBookSection').mockReturnValueOnce(sectionGate.promise);

    renderReadPage('epub-1');

    // Initial loading state before manifest resolves: must NOT fetch font pack yet.
    await waitFor(() => expect(api.getBookManifest).toHaveBeenCalledTimes(1));
    expect(ensureFontPackSpy).not.toHaveBeenCalled();

    // Once reflow manifest resolves, font pack loads immediately even before section finishes.
    manifestGate.resolve(EPUB_MANIFEST);
    await waitFor(() => expect(ensureFontPackSpy).toHaveBeenCalledWith('editorial'));
    expect(ensureFontPackSpy).toHaveBeenCalledTimes(1);

    sectionGate.resolve(EPUB_SECTION);
    await waitFor(() => {
      expect(document.querySelector('[data-zr-reader="reflow"]')).toBeTruthy();
    });
  });

  it('does not load font packs for paged PDF until ThemeSettings or PDF text reflow is opened', async () => {
    const manifestGate = deferred<BookManifest>();
    vi.spyOn(api, 'getBookManifest').mockReturnValueOnce(manifestGate.promise);
    vi.spyOn(api, 'getBookPDFPageText').mockResolvedValue(PDF_PAGE_TEXT);

    renderReadPage('pdf-1');

    await waitFor(() => expect(api.getBookManifest).toHaveBeenCalledTimes(1));
    expect(ensureFontPackSpy).not.toHaveBeenCalled();

    manifestGate.resolve(PDF_MANIFEST);
    await waitFor(() => {
      expect(document.querySelector('[data-zr-reader="paged"]')).toBeTruthy();
    });
    expect(ensureFontPackSpy).not.toHaveBeenCalled();

    // Toggling PDF text reflow mode loads the font pack on demand.
    const textModeBtn = document.querySelector<HTMLButtonElement>('.zr-pdf-text-mode')!;
    expect(textModeBtn).toBeTruthy();
    fireEvent.click(textModeBtn);
    await waitFor(() => expect(ensureFontPackSpy).toHaveBeenCalledWith('editorial'));
    expect(ensureFontPackSpy).toHaveBeenCalledTimes(1);
  });

  it('loads font packs on demand when opening ThemeSettings on a paged PDF', async () => {
    vi.spyOn(api, 'getBookManifest').mockResolvedValueOnce(PDF_MANIFEST);
    vi.spyOn(api, 'getBookPDFPageText').mockResolvedValue(PDF_PAGE_TEXT);

    renderReadPage('pdf-1');

    await waitFor(() => {
      expect(document.querySelector('[data-zr-reader="paged"]')).toBeTruthy();
    });
    expect(ensureFontPackSpy).not.toHaveBeenCalled();

    // Reveal toolbar if collapsed, then open ThemeSettings via its button.
    const themeBtn = screen.getByTitle('字号与排版');
    fireEvent.click(themeBtn);
    await waitFor(() => expect(ensureFontPackSpy).toHaveBeenCalledWith('editorial'));

    // Switching font inside ThemeSettings loads the newly selected pack on demand.
    const classicBtn = await screen.findByRole('button', { name: /书卷楷体/ }, { timeout: 5000 });
    fireEvent.click(classicBtn);
    await waitFor(() => expect(ensureFontPackSpy).toHaveBeenCalledWith('classic'));
  });

  it('does not load font packs while loading or reading a paged CBZ comic', async () => {
    const manifestGate = deferred<BookManifest>();
    vi.spyOn(api, 'getBookManifest').mockReturnValueOnce(manifestGate.promise);

    renderReadPage('cbz-1');

    await waitFor(() => expect(api.getBookManifest).toHaveBeenCalledTimes(1));
    expect(ensureFontPackSpy).not.toHaveBeenCalled();

    manifestGate.resolve(CBZ_MANIFEST);
    await waitFor(() => {
      expect(document.querySelector('[data-zr-reader="paged"]')).toBeTruthy();
    });
    expect(document.querySelector('.zr-pdf-text-mode')).toBeNull();
    expect(ensureFontPackSpy).not.toHaveBeenCalled();
  });

  it('does not load font packs when unauthenticated, offline, or when manifest loading errors', async () => {
    // Unauthenticated
    mockAuth.isAuthenticated = false;
    const unauth = renderReadPage('epub-1');
    await act(async () => {
      await Promise.resolve();
    });
    expect(ensureFontPackSpy).not.toHaveBeenCalled();
    unauth.unmount();

    // Offline
    mockAuth.isAuthenticated = false;
    mockAuth.isOffline = true;
    const offline = renderReadPage('epub-1');
    await act(async () => {
      await Promise.resolve();
    });
    expect(ensureFontPackSpy).not.toHaveBeenCalled();
    offline.unmount();

    // Manifest error
    mockAuth.isAuthenticated = true;
    mockAuth.isOffline = false;
    vi.spyOn(api, 'getBookManifest').mockRejectedValueOnce(new Error('manifest failed'));
    renderReadPage('epub-1');
    await waitFor(() => expect(screen.getByText('manifest failed')).toBeInTheDocument());
    expect(ensureFontPackSpy).not.toHaveBeenCalled();
  });
});
