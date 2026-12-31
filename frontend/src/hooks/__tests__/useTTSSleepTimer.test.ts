import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTTSSleepTimer } from '@/hooks/useTTSSleepTimer';

describe('speech sleep timer', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('keeps the active deadline when a replacement is invalid', () => {
    const onExpire = vi.fn();
    const updateVisibleStatus = vi.fn();
    const { result } = renderHook(() => useTTSSleepTimer({ onExpire, updateVisibleStatus }));
    act(() => result.current.setSleepTimerForMinutes(1));
    const timer = result.current.sleepTimer;
    for (const invalid of [-1, 0, NaN, Infinity, 36000]) {
      act(() => result.current.setSleepTimerForMinutes(invalid));
    }
    expect(result.current.sleepTimer).toBe(timer);
    expect(updateVisibleStatus).toHaveBeenCalledOnce();
    act(() => vi.advanceTimersByTime(60_000));
    expect(onExpire).toHaveBeenCalledOnce();
    expect(result.current.sleepTimer.mode).toBe('off');
  });

  it('fires only the newest deadline and removes timers on cancel and unmount', () => {
    const first = vi.fn();
    const last = vi.fn();
    const { result, rerender, unmount } = renderHook(
      (onExpire: () => void) => useTTSSleepTimer({ onExpire, updateVisibleStatus: vi.fn() }),
      { initialProps: first },
    );
    act(() => {
      result.current.setSleepTimerForMinutes(1);
      result.current.setSleepTimerForMinutes(2);
    });
    rerender(last);
    act(() => vi.advanceTimersByTime(60_000));
    expect(first).not.toHaveBeenCalled();
    expect(last).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(60_000));
    expect(last).toHaveBeenCalledOnce();
    act(() => {
      result.current.setSleepTimerForMinutes(1);
      result.current.clearSleepTimer();
    });
    expect(vi.getTimerCount()).toBe(0);
    act(() => result.current.setSleepTimerForMinutes(1));
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('supports end-of-chapter mode and clears any active minute timeout', () => {
    const onExpire = vi.fn();
    const updateVisibleStatus = vi.fn();
    const { result } = renderHook(() => useTTSSleepTimer({ onExpire, updateVisibleStatus }));

    act(() => result.current.setSleepTimerForMinutes(1));
    expect(vi.getTimerCount()).toBe(1);

    act(() => result.current.setSleepTimerEndOfChapter());
    expect(vi.getTimerCount()).toBe(0);
    expect(result.current.sleepTimer).toEqual({
      mode: 'chapter',
      label: '播完本章后停止',
    });

    act(() => vi.advanceTimersByTime(120_000));
    expect(onExpire).not.toHaveBeenCalled();

    act(() => result.current.clearSleepTimer());
    expect(result.current.sleepTimer.mode).toBe('off');
  });
});
