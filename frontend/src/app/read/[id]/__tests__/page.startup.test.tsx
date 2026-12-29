import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { render, waitFor } from '@/test/render';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ReadPage from '@/app/read/[id]/page';
import { api } from '@/lib/api';
import * as readerFontPacks from '@/lib/reader-font-packs';
import type { BookManifest, RenderedSection } from '@/lib/types';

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
    progress: {
      cfi: 'zr:v1:sec=0&blk=0&off=0',
      percentage: 10,
      updated_at: '2026-06-01T00:00:00Z',
      remote: true,
    },
    isLoading: false,
    emptyProgressConfirmed: false,
    syncStatus: null,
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

const MANIFEST: BookManifest = {
  book_id: 'epub-search',
  content_hash: 'h-search',
  format: 'epub',
  mode: 'reflow',
  title: 'Search Target Book',
  author: 'Author',
  language: 'zh-CN',
  dir: 'ltr',
  total_weight: 200,
  toc: [
    { label: 'Ch 1', href: 'zr:v1:sec=0', section: 0 },
    { label: 'Ch 2', href: 'zr:v1:sec=1', section: 1 },
  ],
  sections: [
    { index: 0, id: 'c0', label: 'Ch 1', weight: 100, linear: true, start_frac: 0, end_frac: 0.5 },
    { index: 1, id: 'c1', label: 'Ch 2', weight: 100, linear: true, start_frac: 0.5, end_frac: 1 },
  ],
};

const SECTIONS: Record<number, RenderedSection> = {
  0: { index: 0, css: '', html: '<p data-zr-block="0">第一章正文</p>', block_count: 1, char_count: 5 },
  1: { index: 1, css: '', html: '<p data-zr-block="0">第二章目标匹配正文</p>', block_count: 1, char_count: 9 },
};

describe('ReadPage searchLocator direct startup', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.spyOn(readerFontPacks, 'ensureReaderFontPack').mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('opens directly to searchLocator section without fetching chapter 0 first and clears router state', async () => {
    vi.spyOn(api, 'getBookManifest').mockResolvedValueOnce(MANIFEST);
    const sectionSpy = vi.spyOn(api, 'getBookSection').mockImplementation(
      async (_id, idx) => SECTIONS[idx],
    );
    let latestState: unknown = null;
    function StateSpy() {
      latestState = useLocation().state;
      return null;
    }

    render(
      <MemoryRouter
        initialEntries={[
          {
            pathname: '/read/epub-search',
            state: {
              fromShelf: true,
              searchLocator: 'zr:v1:sec=1&blk=0&off=3&eblk=0&eoff=7',
            },
          },
        ]}
      >
        <Routes>
          <Route
            path="/read/:id"
            element={
              <>
                <ReadPage />
                <StateSpy />
              </>
            }
          />
        </Routes>
      </MemoryRouter>,
    );

    await waitFor(() => {
      const host = document.querySelector('[data-zr-reader="reflow"]');
      expect(host?.shadowRoot?.textContent).toContain('第二章目标匹配正文');
    });
    expect(sectionSpy.mock.calls[0]?.[1]).toBe(1);
    await waitFor(() => {
      expect(latestState).toEqual({ fromShelf: true });
    });
  });
});
