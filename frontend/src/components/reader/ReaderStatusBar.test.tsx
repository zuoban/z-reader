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
    fireEvent.pointerDown(scrubber);
    fireEvent.change(scrubber, { target: { value: '55.5' } });
    expect(screen.getByText('跳转 55.5%')).toBeInTheDocument();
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
});
