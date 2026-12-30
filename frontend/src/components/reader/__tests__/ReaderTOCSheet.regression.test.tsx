import { useEffect, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@/test/render';
import * as HighlightedTextModule from '@/components/HighlightedText';
import { ReaderTOCSheet } from '@/components/reader/ReaderTOCSheet';
import { useReaderChrome } from '@/hooks/useReaderChrome';
import { PRESET_STYLES } from '@/hooks/useReaderTheme';
import type { TOCItem } from '@/lib/types';

function createFlatTOC(count: number): TOCItem[] {
  return Array.from({ length: count }, (_, index) => ({
    label: `第${index + 1}章 章节标题 ${index + 1}`,
    href: `ch-${index + 1}.xhtml`,
  }));
}

function createNestedLargeTOC(volumes: number, chaptersPerVolume: number): TOCItem[] {
  let chapterNo = 1;
  return Array.from({ length: volumes }, (_, volIdx) => ({
    label: `第${volIdx + 1}卷`,
    href: `vol-${volIdx + 1}.xhtml`,
    subitems: Array.from({ length: chaptersPerVolume }, () => {
      const current = chapterNo++;
      return {
        label: `第${current}章 内容 ${current}`,
        href: `ch-${current}.xhtml`,
      };
    }),
  }));
}

describe('ReaderTOCSheet performance, virtualization, and navigation regressions', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('virtualizes large TOCs (2,000+ chapters) to a bounded DOM window and updates on scroll', () => {
    const toc = createNestedLargeTOC(20, 100); // 2,020 flattened entries
    const tocListRef = { current: null as HTMLDivElement | null };

    render(
      <ReaderTOCSheet
        open
        onOpenChange={vi.fn()}
        toc={toc}
        bookTitle="超长网文"
        bookAuthor="测试作者"
        tocListRef={tocListRef}
        currentChapter="第1章 内容 1"
        currentChapterHref="ch-1.xhtml"
        uiScheme={PRESET_STYLES.light}
        onLocateCurrent={vi.fn()}
        onGoTo={vi.fn()}
      />,
    );

    const listEl = tocListRef.current!;
    expect(listEl).toHaveAttribute('data-toc-virtualized', 'true');
    expect(screen.getByText('2020')).toBeInTheDocument();

    const initialButtons = listEl.querySelectorAll('button');
    expect(initialButtons.length).toBeGreaterThan(10);
    expect(initialButtons.length).toBeLessThan(60);
    expect(screen.getByRole('button', { name: '第1卷' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /第1500章/ })).not.toBeInTheDocument();

    const scrollBody = listEl.parentElement as HTMLDivElement;
    vi.spyOn(scrollBody, 'clientHeight', 'get').mockReturnValue(560);
    scrollBody.scrollTop = 1000 * 46;
    fireEvent.scroll(scrollBody);

    const scrolledButtons = listEl.querySelectorAll('button');
    expect(scrolledButtons.length).toBeGreaterThan(10);
    expect(scrolledButtons.length).toBeLessThan(60);
    expect(screen.queryByRole('button', { name: '第1卷' })).not.toBeInTheDocument();
    expect(
      Array.from(scrolledButtons).some((btn) => Number(btn.dataset.tocIndex) === 1000),
    ).toBe(true);
  });

  it('re-renders only the old and new current chapter nodes when switching chapters', () => {
    const renderedLabels: string[] = [];
    const originalHighlightedText = HighlightedTextModule.HighlightedText;
    vi.spyOn(HighlightedTextModule, 'HighlightedText').mockImplementation((props) => {
      renderedLabels.push(props.text);
      return originalHighlightedText(props);
    });

    const smallToc = createFlatTOC(25);
    const tocListRef = { current: null as HTMLDivElement | null };
    const { rerender } = render(
      <ReaderTOCSheet
        open
        onOpenChange={vi.fn()}
        toc={smallToc}
        bookTitle="章节切换测试"
        bookAuthor=""
        tocListRef={tocListRef}
        currentChapter="第1章 章节标题 1"
        currentChapterHref="ch-1.xhtml"
        uiScheme={PRESET_STYLES.sepia}
        onLocateCurrent={vi.fn()}
        onGoTo={vi.fn()}
      />,
    );

    expect(renderedLabels).toHaveLength(25);
    renderedLabels.length = 0;

    rerender(
      <ReaderTOCSheet
        open
        onOpenChange={vi.fn()}
        toc={smallToc}
        bookTitle="章节切换测试"
        bookAuthor=""
        tocListRef={tocListRef}
        currentChapter="第2章 章节标题 2"
        currentChapterHref="ch-2.xhtml"
        uiScheme={PRESET_STYLES.sepia}
        onLocateCurrent={vi.fn()}
        onGoTo={vi.fn()}
      />,
    );

    expect(renderedLabels).toEqual(['第1章 章节标题 1', '第2章 章节标题 2']);

    // Also verify the same memo isolation on a 2,000-chapter virtualized TOC.
    const hugeToc = createFlatTOC(2000);
    rerender(
      <ReaderTOCSheet
        open
        onOpenChange={vi.fn()}
        toc={hugeToc}
        bookTitle="超长章节切换"
        bookAuthor=""
        tocListRef={tocListRef}
        currentChapter="第1章 章节标题 1"
        currentChapterHref="ch-1.xhtml"
        uiScheme={PRESET_STYLES.sepia}
        onLocateCurrent={vi.fn()}
        onGoTo={vi.fn()}
      />,
    );
    renderedLabels.length = 0;

    rerender(
      <ReaderTOCSheet
        open
        onOpenChange={vi.fn()}
        toc={hugeToc}
        bookTitle="超长章节切换"
        bookAuthor=""
        tocListRef={tocListRef}
        currentChapter="第3章 章节标题 3"
        currentChapterHref="ch-3.xhtml"
        uiScheme={PRESET_STYLES.sepia}
        onLocateCurrent={vi.fn()}
        onGoTo={vi.fn()}
      />,
    );

    expect(renderedLabels).toEqual(['第1章 章节标题 1', '第3章 章节标题 3']);
  });

  it('preserves ArrowDown/ArrowUp/Home/End/Enter keyboard navigation in a virtualized TOC', async () => {
    const toc = createFlatTOC(1500);
    const onGoTo = vi.fn();
    const onOpenChange = vi.fn();
    const tocListRef = { current: null as HTMLDivElement | null };

    render(
      <ReaderTOCSheet
        open
        onOpenChange={onOpenChange}
        toc={toc}
        bookTitle="键盘导航长目录"
        bookAuthor=""
        tocListRef={tocListRef}
        currentChapter="第1章 章节标题 1"
        currentChapterHref="ch-1.xhtml"
        uiScheme={PRESET_STYLES.light}
        onLocateCurrent={vi.fn()}
        onGoTo={onGoTo}
      />,
    );

    const searchInput = screen.getByRole('searchbox', { name: '筛选目录章节' });

    fireEvent.keyDown(searchInput, { key: 'ArrowDown' });
    const firstChapter = screen.getByRole('button', { name: /^第1章 章节标题 1/ });
    expect(firstChapter).toHaveFocus();

    fireEvent.keyDown(firstChapter, { key: 'ArrowDown' });
    const secondChapter = screen.getByRole('button', { name: '第2章 章节标题 2' });
    expect(secondChapter).toHaveFocus();

    fireEvent.keyDown(secondChapter, { key: 'End' });
    const lastChapter = screen.getByRole('button', { name: '第1500章 章节标题 1500' });
    expect(lastChapter).toHaveFocus();

    fireEvent.keyDown(lastChapter, { key: 'Home' });
    const backToFirst = screen.getByRole('button', { name: /^第1章 章节标题 1/ });
    expect(backToFirst).toHaveFocus();

    fireEvent.keyDown(backToFirst, { key: 'ArrowUp' });
    expect(searchInput).toHaveFocus();

    fireEvent.change(searchInput, { target: { value: '1499' } });
    fireEvent.keyDown(searchInput, { key: 'Enter' });
    expect(onGoTo).toHaveBeenCalledWith('ch-1499.xhtml');
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('scrolls to a deep off-screen current chapter in a virtualized TOC via useReaderChrome', async () => {
    const toc = createFlatTOC(2000);

    function Harness() {
      const chrome = useReaderChrome();
      const [chapterHref, setChapterHref] = useState('ch-1500.xhtml');
      const [chapterTitle, setChapterTitle] = useState('第1500章 章节标题 1500');
      const { syncChromeState, scrollToCurrentChapter } = chrome;

      useEffect(() => {
        syncChromeState({
          loading: false,
          tocOpen: true,
          keepHeaderVisible: false,
          currentChapter: chapterTitle,
          currentChapterHref: chapterHref,
        });
      }, [syncChromeState, chapterTitle, chapterHref]);

      return (
        <>
          <button
            type="button"
            onClick={() => {
              setChapterHref('ch-1800.xhtml');
              setChapterTitle('第1800章 章节标题 1800');
            }}
          >
            切到第1800章
          </button>
          <ReaderTOCSheet
            open
            onOpenChange={vi.fn()}
            toc={toc}
            bookTitle="定位测试"
            bookAuthor=""
            tocListRef={chrome.tocListRef}
            currentChapter={chapterTitle}
            currentChapterHref={chapterHref}
            uiScheme={PRESET_STYLES.dark}
            onLocateCurrent={() => {
              scrollToCurrentChapter('smooth');
            }}
            onGoTo={vi.fn()}
          />
        </>
      );
    }

    render(<Harness />);

    // Auto-locate on open via useReaderChrome rAF mounts and marks chapter 1500.
    const chapter1500 = await screen.findByRole('button', { name: /^第1500章 章节标题 1500/ });
    expect(chapter1500).toHaveAttribute('data-current-chapter', 'true');
    expect(chapter1500).toHaveAttribute('aria-current', 'page');

    // Filtering away and clicking locate clears the filter and scrolls back to chapter 1500.
    const searchInput = screen.getByRole('searchbox', { name: '筛选目录章节' });
    fireEvent.change(searchInput, { target: { value: '第5章' } });
    expect(screen.queryByRole('button', { name: /^第1500章/ })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '定位到当前章节：第1500章 章节标题 1500' }));
    await waitFor(() => {
      expect(searchInput).toHaveValue('');
      expect(screen.getByRole('button', { name: /^第1500章 章节标题 1500/ })).toHaveAttribute(
        'data-current-chapter',
        'true',
      );
    });

    // Changing current chapter while open scrolls the virtualized window to chapter 1800.
    act(() => {
      fireEvent.click(screen.getByRole('button', { name: '切到第1800章' }));
    });
    const chapter1800 = await screen.findByRole('button', { name: /^第1800章 章节标题 1800/ });
    expect(chapter1800).toHaveAttribute('data-current-chapter', 'true');
  });
});
