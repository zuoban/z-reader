import { fireEvent, render, screen } from '@/test/render';
import { describe, expect, it, vi } from 'vitest';

import { ReaderTTSMiniPlayer } from '@/components/reader/ReaderTTSMiniPlayer';
import { PRESET_STYLES } from '@/hooks/useReaderTheme';

function renderPlayer(state: 'playing' | 'paused' | 'stopped') {
  const handlers = {
    onTogglePlayback: vi.fn(),
    onStop: vi.fn(),
    onExpand: vi.fn(),
  };
  const view = render(
    <ReaderTTSMiniPlayer
      state={state}
      uiScheme={PRESET_STYLES.sepia}
      safeAreaPaddingBottom="0px"
      {...handlers}
    />,
  );
  return { ...view, ...handlers };
}

describe('ReaderTTSMiniPlayer', () => {
  it('renders nothing while read-aloud is stopped', () => {
    const { container } = renderPlayer('stopped');
    expect(container.querySelector('[data-reader-tts-mini]')).toBeNull();
  });

  it('exposes pause, stop and expand while playing', () => {
    const { onTogglePlayback, onStop, onExpand } = renderPlayer('playing');

    const group = screen.getByRole('group', { name: '朗读迷你播放器' });
    expect(group).toHaveTextContent('正在朗读');
    expect(group.style.getPropertyValue('--reader-status-bg')).toBe(PRESET_STYLES.sepia.bg);

    fireEvent.click(screen.getByRole('button', { name: '暂停朗读' }));
    expect(onTogglePlayback).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: '停止朗读' }));
    expect(onStop).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: '展开朗读控制' }));
    expect(onExpand).toHaveBeenCalledTimes(1);
  });

  it('offers resume while paused', () => {
    const { onTogglePlayback } = renderPlayer('paused');

    const group = screen.getByRole('group', { name: '朗读迷你播放器' });
    expect(group).toHaveTextContent('朗读已暂停');
    expect(group).toHaveClass('touch-manipulation', 'select-none');
    fireEvent.click(screen.getByRole('button', { name: '继续朗读' }));
    expect(onTogglePlayback).toHaveBeenCalledTimes(1);
  });

  it('lifts above the mobile quick-action dock when toolbar and quick dock are visible', () => {
    render(
      <ReaderTTSMiniPlayer
        state="playing"
        uiScheme={PRESET_STYLES.light}
        safeAreaPaddingBottom="0px"
        isToolbarVisible
        mobileQuickDockVisible
        onTogglePlayback={vi.fn()}
        onStop={vi.fn()}
        onExpand={vi.fn()}
      />,
    );

    const group = screen.getByRole('group', { name: '朗读迷你播放器' });
    expect(group.parentElement).toHaveClass('reader-floating-above-mobile-dock');
    expect(screen.getByRole('button', { name: '停止朗读' })).toHaveClass(
      'touch-manipulation',
      'select-none',
    );
  });
});
