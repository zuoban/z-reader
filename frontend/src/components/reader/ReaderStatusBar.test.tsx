import { fireEvent, render, screen } from '@/test/render';
import { describe, expect, it, vi } from 'vitest';
import { ReaderStatusBar } from '@/components/reader/ReaderStatusBar';
import { PRESET_STYLES } from '@/hooks/useReaderTheme';

describe('ReaderStatusBar', () => {
  it('renders a minimal immersive footer trigger when toolbar is hidden', () => {
    const onToggleToolbar = vi.fn();
    const { container } = render(
      <ReaderStatusBar
        percentage={12.34}
        currentChapter="第一章 开篇"
        currentPageLabel="3 / 12"
        safeAreaPaddingBottom="0px"
        uiScheme={PRESET_STYLES.light}
        isToolbarVisible={false}
        onToggleToolbar={onToggleToolbar}
        compactTrailingAction={<button type="button">朗读控制</button>}
      />,
    );

    const expandButton = screen.getByRole('button', { name: '展开操作栏' });
    expect(expandButton).toHaveAttribute('aria-expanded', 'false');
    expect(expandButton).toHaveAttribute('title', '展开操作栏 · 第一章 开篇');
    expect(expandButton).toHaveTextContent('12.3%');
    expect(screen.queryByText('第一章 开篇')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '朗读控制' })).toBeInTheDocument();
    expect(container.querySelector('.reader-immersive-progress-fill')).toHaveStyle({
      width: '12.34%',
    });

    fireEvent.click(expandButton);
    expect(onToggleToolbar).toHaveBeenCalledTimes(1);
  });

  it('renders chapter, page label, and clamped hairline progress when toolbar is visible', () => {
    const onToggleToolbar = vi.fn();
    const { container } = render(
      <ReaderStatusBar
        percentage={142}
        currentChapter="前言"
        currentPageLabel="1/4"
        safeAreaPaddingBottom="0px"
        uiScheme={PRESET_STYLES.dark}
        isToolbarVisible
        onToggleToolbar={onToggleToolbar}
      />,
    );

    const collapseButton = screen.getByRole('button', { name: '收起顶部操作栏' });
    expect(collapseButton).toHaveAttribute('aria-expanded', 'true');
    expect(collapseButton).toHaveAccessibleDescription('全书 100.0% · 前言 · 1/4');
    expect(collapseButton).toHaveTextContent('全书 100.0%');
    expect(screen.getByText('前言')).toHaveAttribute('title', '前言');
    expect(collapseButton).toHaveTextContent('1/4');

    const progressFill = container.querySelector('.reader-status-progress-fill');
    expect(progressFill).toHaveStyle({ width: '100%' });

    fireEvent.click(collapseButton);
    expect(onToggleToolbar).toHaveBeenCalledTimes(1);
  });

  it('supports scrubbing reading progress and keeps synced status quiet', () => {
    const onGoToFraction = vi.fn();
    const { rerender } = render(
      <ReaderStatusBar
        percentage={20}
        currentChapter="第二章"
        currentPageLabel="2/5"
        safeAreaPaddingBottom="0px"
        uiScheme={PRESET_STYLES.light}
        isToolbarVisible
        syncStatus="synced"
        onToggleToolbar={vi.fn()}
        onGoToFraction={onGoToFraction}
      />,
    );

    const status = screen.getByRole('status');
    expect(status).toHaveClass('sr-only');
    expect(status).toHaveTextContent('阅读进度已同步');

    const scrubber = screen.getByRole('slider', { name: '阅读进度跳转' });
    expect(scrubber).toHaveAttribute('aria-valuetext', '20.0% · 第二章');
    expect(scrubber).toHaveClass('touch-manipulation', 'select-none');
    expect(scrubber.parentElement).toHaveClass('reader-status-scrubber-wrap');
    fireEvent.pointerDown(scrubber);
    fireEvent.change(scrubber, { target: { value: '55.5' } });
    expect(screen.getByText('跳转 55.5%')).toBeInTheDocument();
    expect(scrubber).toHaveAttribute('aria-valuetext', '55.5% · 第二章');
    expect(onGoToFraction).not.toHaveBeenCalled();

    fireEvent.pointerUp(scrubber, { target: { value: '55.5' } });
    expect(onGoToFraction).toHaveBeenCalledWith(0.555);

    rerender(
      <ReaderStatusBar
        percentage={55.5}
        currentChapter="第二章"
        currentPageLabel="2/5"
        safeAreaPaddingBottom="0px"
        uiScheme={PRESET_STYLES.light}
        isToolbarVisible
        syncStatus="pending"
        onToggleToolbar={vi.fn()}
        onGoToFraction={onGoToFraction}
      />,
    );
    expect(screen.getByRole('status')).not.toHaveClass('sr-only');
    expect(screen.getByRole('status')).toHaveTextContent('进度已存到本机，等待同步');
  });

  it('renders mobile bottom quick actions with 44px touch targets and safe-area padding only when toolbar is visible', () => {
    const onToc = vi.fn();
    const onTypography = vi.fn();
    const onSearch = vi.fn();
    const onTts = vi.fn();

    const quickActions = [
      { id: 'toc', label: '目录', ariaLabel: '快捷目录', icon: 'toc' as const, active: true, hasPopup: 'dialog' as const, onClick: onToc },
      { id: 'typography', label: '排版', ariaLabel: '快捷排版', icon: 'typography' as const, hasPopup: 'dialog' as const, onClick: onTypography },
      { id: 'search', label: '搜索', ariaLabel: '快捷搜索', icon: 'search' as const, hasPopup: 'dialog' as const, onClick: onSearch },
      { id: 'tts', label: '朗读', ariaLabel: '快捷朗读', icon: 'tts' as const, active: false, onClick: onTts },
    ];

    const { container, rerender } = render(
      <ReaderStatusBar
        percentage={42}
        currentChapter="第三章"
        currentPageLabel="4 / 10"
        safeAreaPaddingBottom="16px"
        uiScheme={PRESET_STYLES.sepia}
        isToolbarVisible
        syncStatus="pending"
        onToggleToolbar={vi.fn()}
        onGoToFraction={vi.fn()}
        getChapterAtFraction={() => '第五章'}
        mobileQuickActions={quickActions}
      />,
    );

    const quickBar = container.querySelector('[data-reader-mobile-quick-bar="true"]') as HTMLElement;
    expect(quickBar).toBeInTheDocument();
    expect(quickBar).toHaveClass('reader-mobile-quick-bar', 'sm:hidden');

    const shell = container.querySelector('.reader-status-bar-shell') as HTMLElement;
    expect(shell).toHaveStyle({ paddingBottom: '16px' });
    expect(screen.getByRole('status')).toHaveAttribute('data-dock-expanded', 'true');

    const tocQuick = screen.getByRole('button', { name: '快捷目录' });
    const typographyQuick = screen.getByRole('button', { name: '快捷排版' });
    const searchQuick = screen.getByRole('button', { name: '快捷搜索' });
    const ttsQuick = screen.getByRole('button', { name: '快捷朗读' });

    for (const button of [tocQuick, typographyQuick, searchQuick, ttsQuick]) {
      expect(button).toHaveClass('min-h-11', 'min-w-11', 'touch-manipulation', 'select-none');
      expect(button).toHaveAttribute('data-reader-interactive', 'true');
    }

    expect(tocQuick).toHaveAttribute('aria-expanded', 'true');
    expect(tocQuick).toHaveAttribute('aria-haspopup', 'dialog');
    expect(tocQuick).toHaveAttribute('data-active', 'true');
    expect(ttsQuick).toHaveAttribute('aria-pressed', 'false');

    // Accessible names remain unambiguous from header controls.
    expect(screen.queryByRole('button', { name: '目录' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '字号与排版' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '朗读控制' })).not.toBeInTheDocument();

    fireEvent.click(tocQuick);
    fireEvent.click(typographyQuick);
    fireEvent.click(searchQuick);
    fireEvent.click(ttsQuick);
    expect(onToc).toHaveBeenCalledTimes(1);
    expect(onTypography).toHaveBeenCalledTimes(1);
    expect(onSearch).toHaveBeenCalledTimes(1);
    expect(onTts).toHaveBeenCalledTimes(1);

    // Scrubber updates aria-valuetext with chapter preview while dragging.
    const scrubber = screen.getByRole('slider', { name: '阅读进度跳转' });
    fireEvent.pointerDown(scrubber);
    fireEvent.change(scrubber, { target: { value: '75' } });
    expect(scrubber).toHaveAttribute('aria-valuetext', '75.0% · 第五章');

    // Hidden in immersive mode when toolbar is collapsed.
    rerender(
      <ReaderStatusBar
        percentage={42}
        currentChapter="第三章"
        currentPageLabel="4 / 10"
        safeAreaPaddingBottom="env(safe-area-inset-bottom, 0px)"
        uiScheme={PRESET_STYLES.sepia}
        isToolbarVisible={false}
        onToggleToolbar={vi.fn()}
        mobileQuickActions={quickActions}
      />,
    );
    expect(container.querySelector('[data-reader-mobile-quick-bar="true"]')).toBeNull();
    expect(screen.getByRole('button', { name: '展开操作栏' })).toHaveClass(
      'touch-manipulation',
      'select-none',
    );
  });

  it('explicitly focuses popup quick actions before onClick so iOS taps preserve sheet trigger focus', () => {
    let activeDuringQuickClick: Element | null = null;
    let activeDuringConflictClick: Element | null = null;
    const onTypography = vi.fn(() => {
      activeDuringQuickClick = document.activeElement;
    });
    const onOpenConflict = vi.fn(() => {
      activeDuringConflictClick = document.activeElement;
    });

    render(
      <ReaderStatusBar
        percentage={35}
        currentChapter="第四章"
        currentPageLabel="3 / 8"
        safeAreaPaddingBottom="0px"
        uiScheme={PRESET_STYLES.light}
        isToolbarVisible
        onOpenConflict={onOpenConflict}
        onToggleToolbar={vi.fn()}
        mobileQuickActions={[
          {
            id: 'typography',
            label: '排版',
            ariaLabel: '快捷排版',
            icon: 'typography',
            hasPopup: 'dialog',
            onClick: onTypography,
          },
        ]}
      />,
    );

    const typographyQuick = screen.getByRole('button', { name: '快捷排版' });
    const conflictButton = screen.getByRole('button', { name: '进度冲突 · 选择阅读位置' });

    // Simulate iOS Safari/WebKit tap where clicking a button does not move focus beforehand.
    expect(document.activeElement).toBe(document.body);
    const quickFocusSpy = vi.spyOn(typographyQuick, 'focus');
    fireEvent.click(typographyQuick);

    expect(quickFocusSpy).toHaveBeenCalledWith({ preventScroll: true });
    expect(onTypography).toHaveBeenCalledTimes(1);
    expect(activeDuringQuickClick).toBe(typographyQuick);
    expect(typographyQuick).toHaveFocus();

    typographyQuick.blur();
    expect(document.activeElement).toBe(document.body);
    const conflictFocusSpy = vi.spyOn(conflictButton, 'focus');
    fireEvent.click(conflictButton);

    expect(conflictFocusSpy).toHaveBeenCalledWith({ preventScroll: true });
    expect(onOpenConflict).toHaveBeenCalledTimes(1);
    expect(activeDuringConflictClick).toBe(conflictButton);
    expect(conflictButton).toHaveFocus();
  });
});
