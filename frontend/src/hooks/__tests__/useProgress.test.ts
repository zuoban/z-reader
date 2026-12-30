import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { ACCESS_GENERATION_KEY, accessStorageKey } from '@/lib/library-access';
import { replayProgress, useProgress } from '@/hooks/useProgress';
import { useShelfProgressSync } from '@/hooks/useShelfProgressSync';
import { ApiError, api } from '@/lib/api';
import type { Progress } from '@/lib/api';

const MOCK_PROGRESS = (overrides: Partial<Progress> = {}): Progress => ({
  book_id: 'book-1',
  user_id: 'user-1',
  cfi: '',
  percentage: 0,
  updated_at: new Date().toISOString(),
  ...overrides,
});

vi.mock('@/lib/api', () => ({
  AUTH_EXPIRED_EVENT: 'z-reader-auth-expired',
  ApiError: class ApiError extends Error {
    status: number;
    details?: unknown;

    constructor(message: string, status: number, details?: unknown) {
      super(message);
      this.status = status;
      this.details = details;
    }
  },
  api: {
    getProgress: vi.fn(),
    saveProgress: vi.fn(),
  },
}));

function deferredProgress() {
  let resolve!: (progress: Progress) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<Progress>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function setDocumentVisibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', {
    value: state,
    writable: true,
  });
}

describe('useProgress', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    localStorage.clear();
    setDocumentVisibility('visible');
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('loads progress from the current access session without replaying the previous queue', async () => {
    const queueKey = 'z-reader-offline-pending-sync-books';
    const progressKey = 'z-reader-offline-progress:book-1';
    localStorage.setItem(accessStorageKey(queueKey, 'previous'), JSON.stringify(['book-1']));
    localStorage.setItem(accessStorageKey(progressKey, 'previous'), JSON.stringify({
      cfi: 'epubcfi(/6/2)', percentage: 10,
    }));
    localStorage.setItem(accessStorageKey(progressKey, 'current'), JSON.stringify({
      cfi: 'epubcfi(/6/4)', percentage: 20,
    }));
    localStorage.setItem(ACCESS_GENERATION_KEY, 'current');
    vi.mocked(api.getProgress).mockResolvedValue(MOCK_PROGRESS({ cfi: '', percentage: 0 }));

    const { result } = renderHook(() => useProgress({ bookId: 'book-1' }));
    expect(result.current.progress).toMatchObject({ cfi: 'epubcfi(/6/4)', percentage: 20 });
    await waitFor(() => expect(api.getProgress).toHaveBeenCalledWith('book-1', expect.any(AbortSignal), 'open'));
    expect(api.saveProgress).not.toHaveBeenCalled();
  });

  it('loads progress on mount', async () => {
    vi.mocked(api.getProgress).mockResolvedValue(
      MOCK_PROGRESS({ cfi: 'epubcfi(/6/2)', percentage: 30 }),
    );

    const { result } = renderHook(() =>
      useProgress({ bookId: 'book-1', autoSaveInterval: 999999, debounceDelay: 100 }),
    );

    expect(result.current.isLoading).toBe(true);

    await act(async () => {
      await Promise.resolve();
    });

    expect(api.getProgress).toHaveBeenCalledWith('book-1', expect.any(AbortSignal), 'open');
    expect(result.current.progress?.cfi).toBe('epubcfi(/6/2)');
    expect(result.current.progress?.percentage).toBe(30);
    expect(result.current.isLoading).toBe(false);
  });

  it('waits for saved progress after authentication enables remote sync', async () => {
    const request = deferredProgress();
    vi.mocked(api.getProgress).mockReturnValue(request.promise);
    const { result, rerender } = renderHook(
      ({ enabled }) => useProgress({ bookId: 'book-1', remoteSyncEnabled: enabled }),
      { initialProps: { enabled: false } },
    );

    await act(async () => {});
    expect(result.current.isLoading).toBe(false);
    expect(api.getProgress).not.toHaveBeenCalled();

    rerender({ enabled: true });
    expect(result.current.isLoading).toBe(true);

    await act(async () => {
      request.resolve(MOCK_PROGRESS({ cfi: 'zr:v1:sec=1', percentage: 50 }));
    });
    expect(result.current.progress?.cfi).toBe('zr:v1:sec=1');
    expect(result.current.isLoading).toBe(false);
  });

  it('returns empty when no saved progress', async () => {
    vi.mocked(api.getProgress).mockResolvedValue(MOCK_PROGRESS({ cfi: '', percentage: 0 }));

    const { result } = renderHook(() =>
      useProgress({ bookId: 'book-1', autoSaveInterval: 999999 }),
    );

    await act(async () => {
      await Promise.resolve();
    });

    expect(result.current.progress).toBeNull();
    expect(result.current.isLoading).toBe(false);
  });

  it('hydrates synchronously from offline localStorage snapshot and ignores corrupt cache', async () => {
    localStorage.setItem(
      'z-reader-offline-progress:book-1',
      JSON.stringify({
        cfi: 'epubcfi(/6/8)',
        percentage: 42,
        updated_at: '2026-05-02T10:00:00.000Z',
        device_id: 'dev-local',
      }),
    );
    vi.mocked(api.getProgress).mockResolvedValue(
      MOCK_PROGRESS({
        cfi: 'epubcfi(/6/4)',
        percentage: 20,
        updated_at: '2026-05-01T10:00:00.000Z',
      }),
    );

    const { result } = renderHook(() =>
      useProgress({ bookId: 'book-1', autoSaveInterval: 999999 }),
    );

    // Hydrated synchronously before remote finishes
    expect(result.current.isLoading).toBe(false);
    expect(result.current.progress).toMatchObject({
      cfi: 'epubcfi(/6/8)',
      percentage: 42,
      remote: false,
    });

    // After remote loads, newer local cache wins over older remote progress
    await act(async () => {
      await Promise.resolve();
    });

    expect(result.current.progress?.cfi).toBe('epubcfi(/6/8)');
    expect(result.current.progress?.percentage).toBe(42);

    // Corrupt localStorage does not throw
    localStorage.setItem('z-reader-offline-progress:book-bad', '{invalid-json');
    vi.mocked(api.getProgress).mockResolvedValue(MOCK_PROGRESS({ cfi: '', percentage: 0 }));
    const { result: badResult } = renderHook(() =>
      useProgress({ bookId: 'book-bad', autoSaveInterval: 999999 }),
    );
    expect(badResult.current.isLoading).toBe(true);
    await act(async () => {
      await Promise.resolve();
    });
    expect(badResult.current.progress).toBeNull();
  });

  it('keeps remote progress when remote timestamp is newer than local offline cache', async () => {
    localStorage.setItem(
      'z-reader-offline-progress:book-1',
      JSON.stringify({
        cfi: 'epubcfi(/6/2)',
        percentage: 15,
        updated_at: '2026-05-01T08:00:00.000Z',
      }),
    );
    vi.mocked(api.getProgress).mockResolvedValue(
      MOCK_PROGRESS({
        cfi: 'epubcfi(/6/10)',
        percentage: 65,
        updated_at: '2026-05-02T12:00:00.000Z',
      }),
    );

    const { result } = renderHook(() =>
      useProgress({ bookId: 'book-1', autoSaveInterval: 999999 }),
    );

    await act(async () => {
      await Promise.resolve();
    });

    expect(result.current.progress?.cfi).toBe('epubcfi(/6/10)');
    expect(result.current.progress?.percentage).toBe(65);
  });

  it('falls back to offline localStorage progress when initial remote load fails', async () => {
    localStorage.setItem(
      'z-reader-offline-progress:book-1',
      JSON.stringify({
        cfi: 'epubcfi(/6/12)',
        percentage: 77,
        updated_at: '2026-05-02T09:00:00.000Z',
      }),
    );
    vi.mocked(api.getProgress).mockRejectedValue(new Error('Offline'));

    const { result } = renderHook(() =>
      useProgress({ bookId: 'book-1', autoSaveInterval: 999999 }),
    );

    await act(async () => {
      await Promise.resolve();
    });

    expect(result.current.isLoading).toBe(false);
    expect(result.current.progress?.cfi).toBe('epubcfi(/6/12)');
    expect(result.current.progress?.percentage).toBe(77);
  });

  it('updates progress without immediate save', async () => {
    vi.mocked(api.getProgress).mockResolvedValue(MOCK_PROGRESS({ cfi: '', percentage: 0 }));

    const { result } = renderHook(() =>
      useProgress({ bookId: 'book-1', autoSaveInterval: 999999, debounceDelay: 100 }),
    );

    await act(async () => {
      await Promise.resolve();
    });

    act(() => {
      result.current.updateProgress('epubcfi(/6/4)', 50);
    });

    expect(result.current.progress).toEqual({ cfi: 'epubcfi(/6/4)', percentage: 50 });
    expect(api.saveProgress).not.toHaveBeenCalled();
  });

  it('debounced save after delay', async () => {
    vi.mocked(api.getProgress).mockResolvedValue(
      MOCK_PROGRESS({ cfi: 'epubcfi(/2)', percentage: 10, updated_at: '2024-01-01T00:00:00Z' }),
    );
    vi.mocked(api.saveProgress).mockResolvedValue(
      MOCK_PROGRESS({ cfi: 'epubcfi(/6/4)', percentage: 50, updated_at: '2024-01-01T00:05:00Z' }),
    );

    const { result } = renderHook(() =>
      useProgress({ bookId: 'book-1', autoSaveInterval: 200, debounceDelay: 100 }),
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });

    act(() => {
      result.current.updateProgress('epubcfi(/6/4)', 50);
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(350);
    });

    expect(api.saveProgress).toHaveBeenCalledTimes(1);
    expect(api.saveProgress).toHaveBeenCalledWith('book-1', 'epubcfi(/6/4)', 50, {
      expectedUpdatedAt: '2024-01-01T00:00:00Z',
      deviceId: expect.any(String),
    });
  });

  it('saveNow forces immediate save', async () => {
    vi.mocked(api.getProgress).mockResolvedValue(MOCK_PROGRESS({ cfi: '', percentage: 0 }));
    vi.mocked(api.saveProgress).mockResolvedValue(
      MOCK_PROGRESS({ cfi: 'epubcfi(/6/4)', percentage: 50 }),
    );

    const { result } = renderHook(() =>
      useProgress({ bookId: 'book-1', autoSaveInterval: 999999, debounceDelay: 5000 }),
    );

    await act(async () => {
      await Promise.resolve();
    });

    act(() => {
      result.current.updateProgress('epubcfi(/6/4)', 50);
    });

    expect(api.saveProgress).not.toHaveBeenCalled();

    await act(async () => {
      result.current.saveNow();
      await Promise.resolve();
    });

    expect(api.saveProgress).toHaveBeenCalledWith('book-1', 'epubcfi(/6/4)', 50, {
      createOnly: true,
      deviceId: expect.any(String),
    });
  });

  it('skips save when change is less than 1%', async () => {
    vi.mocked(api.getProgress).mockResolvedValue(
      MOCK_PROGRESS({ cfi: 'epubcfi(/6/2)', percentage: 50 }),
    );
    vi.mocked(api.saveProgress).mockResolvedValue(MOCK_PROGRESS());

    const { result } = renderHook(() =>
      useProgress({ bookId: 'book-1', autoSaveInterval: 100, debounceDelay: 50 }),
    );

    await act(async () => {
      await Promise.resolve();
    });

    act(() => {
      result.current.updateProgress('epubcfi(/6/2)', 50.5);
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });

    expect(api.saveProgress).not.toHaveBeenCalled();
  });

  it('handles load progress error gracefully', async () => {
    vi.mocked(api.getProgress).mockRejectedValue(new Error('Network error'));

    const { result } = renderHook(() =>
      useProgress({ bookId: 'book-1', autoSaveInterval: 999999 }),
    );

    await act(async () => {
      await Promise.resolve();
    });

    expect(result.current.isLoading).toBe(false);
    expect(result.current.progress).toBeNull();
  });

  it('custom debounce delay does not cause immediate save', async () => {
    vi.mocked(api.getProgress).mockResolvedValue(MOCK_PROGRESS({ cfi: '', percentage: 0 }));
    vi.mocked(api.saveProgress).mockResolvedValue(
      MOCK_PROGRESS({ cfi: 'epubcfi(/6/4)', percentage: 50 }),
    );

    const { result } = renderHook(() =>
      useProgress({ bookId: 'book-1', autoSaveInterval: 999999, debounceDelay: 5000 }),
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });

    act(() => {
      result.current.updateProgress('epubcfi(/6/4)', 50);
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(api.saveProgress).not.toHaveBeenCalled();

    await act(async () => {
      result.current.saveNow();
      await Promise.resolve();
    });
    expect(api.saveProgress).toHaveBeenCalled();
  });

  it('replays the latest edit on the original version after an autosave fails', async () => {
    const version = '2026-05-01T00:00:00Z';
    const request = deferredProgress();
    vi.mocked(api.getProgress).mockResolvedValue(
      MOCK_PROGRESS({ cfi: 'start', updated_at: version }),
    );
    vi.mocked(api.saveProgress)
      .mockReturnValueOnce(request.promise)
      .mockResolvedValueOnce(MOCK_PROGRESS({ cfi: 'latest', percentage: 40 }));
    const { result } = renderHook(() => useProgress({
      bookId: 'book-1', autoSaveInterval: 200, debounceDelay: 100,
    }));
    await act(async () => {});
    act(() => result.current.updateProgress('first', 30));
    await act(async () => { await vi.advanceTimersByTimeAsync(350); });
    const options = { expectedUpdatedAt: version, deviceId: expect.any(String) };
    expect(api.saveProgress).toHaveBeenCalledWith('book-1', 'first', 30, options);

    act(() => result.current.updateProgress('latest', 40));
    await act(async () => request.reject(new TypeError('Network down')));
    const key = 'z-reader-offline-progress:book-1';
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({
      cfi: 'latest', percentage: 40, expected_updated_at: version,
    });

    await act(async () => { window.dispatchEvent(new Event('online')); });
    expect(api.saveProgress).toHaveBeenCalledTimes(2);
    expect(api.saveProgress).toHaveBeenLastCalledWith('book-1', 'latest', 40, options);
    expect(localStorage.getItem(key)).toBeNull();
  });

  it('queues offline backup on network save error and syncs when back online', async () => {
    vi.mocked(api.getProgress).mockResolvedValue(MOCK_PROGRESS({ cfi: '', percentage: 0 }));
    vi.mocked(api.saveProgress)
      .mockRejectedValueOnce(new Error('Network down'))
      .mockResolvedValueOnce(MOCK_PROGRESS({ cfi: 'epubcfi(/6/6)', percentage: 55 }));

    const { result } = renderHook(() =>
      useProgress({ bookId: 'book-1', autoSaveInterval: 999999 }),
    );

    await act(async () => {
      await Promise.resolve();
    });

    act(() => {
      result.current.updateProgress('epubcfi(/6/6)', 55);
    });

    await act(async () => {
      result.current.saveNow();
      await Promise.resolve();
    });

    const cachedRaw = localStorage.getItem('z-reader-offline-progress:book-1');
    expect(cachedRaw).not.toBeNull();
    expect(JSON.parse(cachedRaw!)).toMatchObject({ cfi: 'epubcfi(/6/6)', percentage: 55 });
    expect(JSON.parse(localStorage.getItem('z-reader-offline-pending-sync-books')!)).toEqual(['book-1']);
    expect(result.current.progress).toMatchObject({ cfi: 'epubcfi(/6/6)', percentage: 55, remote: false });

    expect(result.current.syncStatus).toBe('pending');

    // Trigger online recovery
    await act(async () => {
      window.dispatchEvent(new Event('online'));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(api.saveProgress).toHaveBeenCalledTimes(2);
    expect(api.saveProgress).toHaveBeenLastCalledWith('book-1', 'epubcfi(/6/6)', 55, {
      createOnly: true,
      deviceId: expect.any(String),
    });
    expect(localStorage.getItem('z-reader-offline-progress:book-1')).toBeNull();
    expect(JSON.parse(localStorage.getItem('z-reader-offline-pending-sync-books')!)).toEqual([]);
    expect(result.current.syncStatus).toBe('synced');
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(result.current.syncStatus).toBeNull();
  });

  it('keeps B’s server progress when A reconnects with a stale offline position', async () => {
    const initial = MOCK_PROGRESS({
      cfi: 'epubcfi(/6/2)', percentage: 10, updated_at: '2026-05-01T00:00:00.123456789Z',
    });
    let server = initial;
    vi.mocked(api.getProgress).mockImplementation(async () => server);
    vi.mocked(api.saveProgress).mockImplementation(async (_id, cfi, percentage, options) => {
      if (options?.expectedUpdatedAt !== server.updated_at) {
        throw new ApiError('Conflict', 409, { progress: server });
      }
      server = MOCK_PROGRESS({ cfi, percentage });
      return server;
    });
    const openReader = () => renderHook(() =>
      useProgress({ bookId: 'book-1', autoSaveInterval: 999999 }),
    );
    const first = openReader();
    await act(async () => {});
    first.unmount();

    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const { result } = openReader();
    await act(async () => {});
    act(() => {
      result.current.updateProgress('epubcfi(/6/4)', 20);
      result.current.saveNow();
      result.current.updateProgress('epubcfi(/6/6)', 30);
      result.current.saveNow();
    });
    expect(api.saveProgress).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem('z-reader-offline-progress:book-1')!))
      .toMatchObject({ expected_updated_at: initial.updated_at });

    const fromB = MOCK_PROGRESS({
      cfi: 'epubcfi(/6/20)', percentage: 80, updated_at: '2026-05-02T00:00:00Z',
    });
    server = fromB;
    online.mockReturnValue(true);
    await act(async () => {
      window.dispatchEvent(new Event('online'));
      window.dispatchEvent(new Event('online'));
    });
    expect(api.saveProgress).toHaveBeenCalledExactlyOnceWith('book-1', 'epubcfi(/6/6)', 30, {
      expectedUpdatedAt: initial.updated_at,
      deviceId: expect.any(String),
    });
    expect(server).toEqual(fromB);
    expect(result.current.conflict?.remote).toEqual(fromB);
    expect(localStorage.getItem('z-reader-offline-progress:book-1')).toContain('epubcfi(/6/6)');
    expect(result.current.progress).toMatchObject({ cfi: 'epubcfi(/6/6)', remote: false });

    await act(async () => {
      result.current.updateProgress('epubcfi(/6/8)', 40);
      result.current.saveNow();
    });
    expect(api.saveProgress).toHaveBeenCalledTimes(1);
    expect(result.current.conflict?.local.percentage).toBe(40);
    await act(async () => { result.current.resolveConflict('local'); });
    expect(result.current.conflict).toBeNull();
    expect(server.percentage).toBe(40);
    expect(api.saveProgress).toHaveBeenLastCalledWith('book-1', 'epubcfi(/6/8)', 40, {
      expectedUpdatedAt: fromB.updated_at,
      deviceId: expect.any(String),
    });
  });

  it('preserves unconfirmed data across a 503 and advances the base after a successful replay', async () => {
    const initial = '2026-05-01T00:00:00Z';
    const afterFirstReplay = '2026-05-02T00:00:00Z';
    vi.mocked(api.getProgress).mockResolvedValue(MOCK_PROGRESS({
      cfi: 'epubcfi(/6/2)', percentage: 10, updated_at: initial,
    }));
    const firstReplay = deferredProgress();
    vi.mocked(api.saveProgress)
      .mockRejectedValueOnce(new ApiError('Unavailable', 503))
      .mockRejectedValueOnce(new ApiError('Unavailable', 503))
      .mockReturnValueOnce(firstReplay.promise)
      .mockResolvedValueOnce(MOCK_PROGRESS({ cfi: 'epubcfi(/6/8)', percentage: 40 }));
    const { result } = renderHook(() => useProgress({ bookId: 'book-1', autoSaveInterval: 999999 }));
    await act(async () => {});
    await act(async () => {
      result.current.updateProgress('epubcfi(/6/4)', 20);
      result.current.saveNow();
    });
    const queued = localStorage.getItem('z-reader-offline-progress:book-1');
    expect(queued).not.toBeNull();
    // Leave the reader open and online without dispatching any browser events.
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(api.saveProgress).toHaveBeenCalledTimes(2);
    expect(localStorage.getItem('z-reader-offline-progress:book-1')).toBe(queued);
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(api.saveProgress).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(api.saveProgress).toHaveBeenNthCalledWith(3, 'book-1', 'epubcfi(/6/4)', 20, {
      expectedUpdatedAt: initial, deviceId: expect.any(String),
    });
    act(() => {
      result.current.updateProgress('epubcfi(/6/8)', 40);
      result.current.saveNow();
    });
    await act(async () => {
      firstReplay.resolve(MOCK_PROGRESS({
        cfi: 'epubcfi(/6/4)', percentage: 20, updated_at: afterFirstReplay,
      }));
    });
    expect(api.saveProgress).toHaveBeenNthCalledWith(4, 'book-1', 'epubcfi(/6/8)', 40, {
      expectedUpdatedAt: afterFirstReplay, deviceId: expect.any(String),
    });
    expect(localStorage.getItem('z-reader-offline-progress:book-1')).toBeNull();
    expect(result.current.progress?.cfi).toBe('epubcfi(/6/8)');
  });

  it('caps the retry delay while the server remains unavailable', async () => {
    localStorage.setItem('z-reader-offline-pending-sync-books', JSON.stringify(['book-1']));
    localStorage.setItem('z-reader-offline-progress:book-1', JSON.stringify({
      cfi: 'epubcfi(/6/4)', percentage: 20,
    }));
    vi.mocked(api.getProgress).mockResolvedValue(MOCK_PROGRESS());
    vi.mocked(api.saveProgress).mockRejectedValue(new ApiError('Unavailable', 503));
    renderHook(() => useProgress({ bookId: 'book-1', autoSaveInterval: 999999 }));
    await act(async () => {});
    expect(api.saveProgress).toHaveBeenCalledTimes(1);

    for (const [index, delay] of [1000, 2000, 4000, 8000, 16000, 30000, 30000].entries()) {
      await act(async () => { await vi.advanceTimersByTimeAsync(delay); });
      expect(api.saveProgress).toHaveBeenCalledTimes(index + 2);
    }
  });

  it.each(['offline', 'disabled', 'access change', 'unmount'])(
    'stops scheduled replay on %s and retains queued progress',
    async (reason) => {
      const queueKey = 'z-reader-offline-pending-sync-books';
      const snapshotKey = 'z-reader-offline-progress:book-1';
      const snapshot = JSON.stringify({ cfi: 'epubcfi(/6/4)', percentage: 20 });
      localStorage.setItem(queueKey, JSON.stringify(['book-1']));
      localStorage.setItem(snapshotKey, snapshot);
      vi.mocked(api.getProgress).mockResolvedValue(MOCK_PROGRESS());
      vi.mocked(api.saveProgress)
        .mockRejectedValueOnce(new ApiError('Unavailable', 503))
        .mockResolvedValue(MOCK_PROGRESS({ cfi: 'epubcfi(/6/4)', percentage: 20 }));
      const { rerender, unmount } = renderHook(
        ({ enabled }) => useProgress({ bookId: 'book-1', remoteSyncEnabled: enabled }),
        { initialProps: { enabled: true } },
      );
      await act(async () => {});
      expect(api.saveProgress).toHaveBeenCalledTimes(1);

      if (reason === 'offline') {
        vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
        window.dispatchEvent(new Event('offline'));
      } else if (reason === 'disabled') {
        rerender({ enabled: false });
      } else if (reason === 'access change') {
        localStorage.setItem(ACCESS_GENERATION_KEY, 'new-session');
        window.dispatchEvent(new StorageEvent('storage', { key: ACCESS_GENERATION_KEY }));
      } else {
        unmount();
      }
      await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
      expect(api.saveProgress).toHaveBeenCalledTimes(1);
      expect(localStorage.getItem(snapshotKey)).toBe(snapshot);
      expect(JSON.parse(localStorage.getItem(queueKey)!)).toEqual(['book-1']);

      if (reason === 'offline' || reason === 'disabled') {
        await act(async () => {
          if (reason === 'offline') {
            vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
            window.dispatchEvent(new Event('online'));
          } else {
            rerender({ enabled: true });
          }
        });
        expect(api.saveProgress).toHaveBeenCalledTimes(2);
        expect(localStorage.getItem(snapshotKey)).toBeNull();
      }
    },
  );

  it('resumes on remount after a previous reader’s in-flight replay fails', async () => {
    const queueKey = 'z-reader-offline-pending-sync-books';
    const snapshotKey = 'z-reader-offline-progress:book-1';
    localStorage.setItem(queueKey, JSON.stringify(['book-1']));
    localStorage.setItem(snapshotKey, JSON.stringify({ cfi: 'epubcfi(/6/4)', percentage: 20 }));
    const replay = deferredProgress();
    vi.mocked(api.getProgress).mockResolvedValue(MOCK_PROGRESS());
    vi.mocked(api.saveProgress)
      .mockReturnValueOnce(replay.promise)
      .mockResolvedValueOnce(MOCK_PROGRESS({ cfi: 'epubcfi(/6/4)', percentage: 20 }));

    const openReader = () => renderHook(() => useProgress({ bookId: 'book-1' }));
    const first = openReader();
    expect(api.saveProgress).toHaveBeenCalledTimes(1);
    first.unmount();
    openReader();
    await act(async () => {});
    expect(api.saveProgress).toHaveBeenCalledTimes(1);

    await act(async () => { replay.reject(new ApiError('Unavailable', 503)); });
    expect(api.saveProgress).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(api.saveProgress).toHaveBeenCalledTimes(2);
    expect(localStorage.getItem(snapshotKey)).toBeNull();
  });

  it('uses conditional creation for a legacy queue and retains a newer edit when replay conflicts', async () => {
    const snapshotKey = 'z-reader-offline-progress:book-1';
    localStorage.setItem('z-reader-offline-pending-sync-books', JSON.stringify(['book-1']));
    localStorage.setItem(snapshotKey, JSON.stringify({
      cfi: 'epubcfi(/6/4)', percentage: 20, updated_at: '2099-05-02T00:00:00Z',
    }));
    const fromB = MOCK_PROGRESS({
      cfi: 'epubcfi(/6/20)', percentage: 80, updated_at: '2026-05-02T00:00:00Z',
    });
    vi.mocked(api.getProgress).mockResolvedValue(fromB);
    const replay = deferredProgress();
    vi.mocked(api.saveProgress).mockReturnValueOnce(replay.promise);
    const { result } = renderHook(() => useProgress({ bookId: 'book-1', autoSaveInterval: 999999 }));
    await act(async () => {});
    expect(api.saveProgress).toHaveBeenCalledExactlyOnceWith('book-1', 'epubcfi(/6/4)', 20, {
      createOnly: true, deviceId: expect.any(String),
    });
    act(() => {
      result.current.updateProgress('epubcfi(/6/6)', 30);
      result.current.saveNow();
    });
    const newer = localStorage.getItem(snapshotKey);
    await act(async () => { replay.reject(new ApiError('Conflict', 409, { progress: fromB })); });
    expect(api.saveProgress).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(snapshotKey)).toBe(newer);
    expect(JSON.parse(newer!)).toMatchObject({ cfi: 'epubcfi(/6/6)', expected_updated_at: null });
  });

  it('keeps an unsaved offline edit on its original base after a replay conflict', async () => {
    const initial = MOCK_PROGRESS({
      cfi: 'epubcfi(/6/2)', percentage: 10, updated_at: '2026-05-01T00:00:00Z',
    });
    const fromB = MOCK_PROGRESS({
      cfi: 'epubcfi(/6/20)', percentage: 80, updated_at: '2026-05-02T00:00:00Z',
    });
    vi.mocked(api.getProgress).mockResolvedValue(initial);
    const conflict = new ApiError('Conflict', 409, { progress: fromB });
    vi.mocked(api.saveProgress).mockRejectedValue(conflict);
    const online = vi.spyOn(navigator, 'onLine', 'get');
    const { result } = renderHook(() => useProgress({ bookId: 'book-1', autoSaveInterval: 999999 }));
    await act(async () => {});
    online.mockReturnValue(false);
    act(() => {
      result.current.updateProgress('epubcfi(/6/4)', 20);
      result.current.saveNow();
      result.current.updateProgress('epubcfi(/6/8)', 40);
    });
    online.mockReturnValue(true);
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await act(async () => { result.current.saveNow(); });

    expect(api.saveProgress).toHaveBeenCalledTimes(1);
    expect(JSON.parse(localStorage.getItem('z-reader-offline-progress:book-1')!))
      .toMatchObject({ cfi: 'epubcfi(/6/8)', expected_updated_at: initial.updated_at });
    expect(result.current.progress?.cfi).toBe('epubcfi(/6/8)');
    expect(result.current.syncStatus).toBe('conflict');
  });

  it('reloads latest remote progress on 409 conflict and ignores offline queue on non-409 ApiError', async () => {
    vi.mocked(api.getProgress)
      .mockResolvedValueOnce(MOCK_PROGRESS({ cfi: 'epubcfi(/6/2)', percentage: 10, updated_at: '2026-05-01T00:00:00Z' }))
      .mockResolvedValueOnce(MOCK_PROGRESS({ cfi: 'epubcfi(/6/20)', percentage: 80, updated_at: '2026-05-01T01:00:00Z' }));
    vi.mocked(api.saveProgress)
      .mockRejectedValueOnce(new ApiError('Conflict', 409))
      .mockRejectedValueOnce(new ApiError('Bad Request', 400));

    const { result } = renderHook(() =>
      useProgress({ bookId: 'book-1', autoSaveInterval: 999999 }),
    );

    await act(async () => {
      await Promise.resolve();
    });

    act(() => {
      result.current.updateProgress('epubcfi(/6/4)', 30);
    });

    await act(async () => {
      result.current.saveNow();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(result.current.conflict?.remote?.percentage).toBe(80);
    expect(result.current.progress?.percentage).toBe(30);
    expect(localStorage.getItem('z-reader-offline-progress:book-1')).toContain('epubcfi(/6/4)');
    act(() => { result.current.resolveConflict('remote'); });
    expect(result.current.conflict).toBeNull();
    expect(result.current.progress?.cfi).toBe('epubcfi(/6/20)');
    expect(result.current.progress?.percentage).toBe(80);
    expect(localStorage.getItem('z-reader-offline-progress:book-1')).toBeNull();

    // Non-409 ApiError does not store offline backup
    act(() => {
      result.current.updateProgress('epubcfi(/6/22)', 85);
    });
    await act(async () => {
      result.current.saveNow();
      await Promise.resolve();
    });
    expect(localStorage.getItem('z-reader-offline-progress:book-1')).toBeNull();
  });

  it('handles syncOfflineProgressQueue edge cases (missing entry, ApiError discard, network break)', async () => {
    localStorage.setItem(
      'z-reader-offline-pending-sync-books',
      JSON.stringify(['missing-book', 'bad-book', 'retry-book', 'later-book']),
    );
    localStorage.setItem(
      'z-reader-offline-progress:bad-book',
      JSON.stringify({ cfi: 'epubcfi(/bad)', percentage: 10, device_id: 'd1' }),
    );
    localStorage.setItem(
      'z-reader-offline-progress:retry-book',
      JSON.stringify({ cfi: 'epubcfi(/retry)', percentage: 20, device_id: 'd1' }),
    );
    localStorage.setItem(
      'z-reader-offline-progress:later-book',
      JSON.stringify({ cfi: 'epubcfi(/later)', percentage: 30, device_id: 'd1' }),
    );

    vi.mocked(api.getProgress).mockResolvedValue(MOCK_PROGRESS({ cfi: '', percentage: 0 }));
    vi.mocked(api.saveProgress)
      .mockRejectedValueOnce(new ApiError('Invalid CFI', 422))
      .mockRejectedValueOnce(new Error('Network interrupted'))
      .mockResolvedValue(MOCK_PROGRESS({ cfi: 'epubcfi(/saved)' }));

    renderHook(() => useProgress({ bookId: 'book-current', autoSaveInterval: 999999 }));

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // missing-book and bad-book removed; retry-book and later-book kept after network break
    expect(localStorage.getItem('z-reader-offline-progress:bad-book')).toBeNull();
    expect(localStorage.getItem('z-reader-offline-progress:retry-book')).not.toBeNull();
    expect(JSON.parse(localStorage.getItem('z-reader-offline-pending-sync-books')!)).toEqual([
      'retry-book',
      'later-book',
    ]);

    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(vi.mocked(api.saveProgress).mock.calls.map(([id]) => id)).toEqual([
      'bad-book', 'retry-book', 'retry-book', 'later-book',
    ]);
    expect(JSON.parse(localStorage.getItem('z-reader-offline-pending-sync-books')!)).toEqual([]);
  });

  it('saves once when the same pending position is flushed by lifecycle events', async () => {
    vi.mocked(api.getProgress).mockResolvedValue(
      MOCK_PROGRESS({ cfi: 'epubcfi(/6/2)', percentage: 10, updated_at: '2026-05-01T00:00:00Z' }),
    );
    const request = deferredProgress();
    vi.mocked(api.saveProgress).mockReturnValue(request.promise);

    const { result } = renderHook(() =>
      useProgress({ bookId: 'book-1', autoSaveInterval: 999999, debounceDelay: 5000 }),
    );

    await act(async () => {
      await Promise.resolve();
    });

    act(() => {
      window.dispatchEvent(new Event('pagehide'));
    });
    expect(api.saveProgress).not.toHaveBeenCalled();

    act(() => {
      result.current.updateProgress('epubcfi(/6/6)', 30);
      setDocumentVisibility('hidden');
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('beforeunload'));
      window.dispatchEvent(new Event('pagehide'));
    });
    expect(api.saveProgress).toHaveBeenCalledExactlyOnceWith('book-1', 'epubcfi(/6/6)', 30, {
      expectedUpdatedAt: '2026-05-01T00:00:00Z',
      deviceId: expect.any(String),
    });
    const key = 'z-reader-offline-progress:book-1';
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({
      cfi: 'epubcfi(/6/6)', expected_updated_at: '2026-05-01T00:00:00Z',
    });
    await act(async () => request.resolve(MOCK_PROGRESS({ cfi: 'epubcfi(/6/6)', percentage: 30 })));
    expect(localStorage.getItem(key)).toBeNull();
    expect(JSON.parse(localStorage.getItem('z-reader-offline-pending-sync-books')!)).toEqual([]);
    window.dispatchEvent(new Event('pagehide'));
    expect(api.saveProgress).toHaveBeenCalledTimes(1);
  });

  it('tracks queue edits from another tab and refreshes on visibility', async () => {
    const key = 'z-reader-offline-pending-sync-books';
    const refresh = vi.fn();
    const { result } = renderHook(() => useShelfProgressSync(false, refresh));
    await act(async () => {});
    localStorage.setItem(key, '["a"]');
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: 'other' })); });
    expect(result.current.pending).toBe(0);
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key })); });
    expect(result.current.pending).toBe(1);
    localStorage.removeItem(key);
    setDocumentVisibility('hidden');
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(result.current.pending).toBe(1);
    setDocumentVisibility('visible');
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(result.current.pending).toBe(0);
    expect(api.saveProgress).not.toHaveBeenCalled();
  });

  it('replays on a visible shelf, refreshing successful saves and retaining conflicts', async () => {
    const queue = 'z-reader-offline-pending-sync-books';
    const prefix = 'z-reader-offline-progress:';
    localStorage.setItem(queue, JSON.stringify(['a', 'b']));
    for (const id of ['a', 'b']) {
      localStorage.setItem(prefix + id, JSON.stringify({
        cfi: `chapter-${id}`, percentage: 42, expected_updated_at: 'original',
      }));
    }
    vi.mocked(api.saveProgress).mockRejectedValueOnce(new ApiError('conflict', 409))
      .mockResolvedValueOnce(MOCK_PROGRESS({ book_id: 'b', cfi: 'chapter-b' }));
    const refresh = vi.fn();
    const { result, rerender } = renderHook((online: boolean) => useShelfProgressSync(online, refresh),
      { initialProps: false });
    await act(async () => {});
    expect(api.saveProgress).not.toHaveBeenCalled();
    rerender(true);
    await waitFor(() => expect(result.current).toEqual({ pending: 1, conflictId: 'a' }));
    expect(api.saveProgress).toHaveBeenCalledWith('b', 'chapter-b', 42,
      expect.objectContaining({ expectedUpdatedAt: 'original' }));
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(JSON.parse(localStorage.getItem(queue)!)).toEqual(['a']);
    expect(localStorage.getItem(prefix + 'a')).toContain('chapter-a');
    expect(localStorage.getItem(prefix + 'b')).toBeNull();
  });

  it('checkpoints an already transmitting autosave on exit without sending it twice', async () => {
    vi.mocked(api.getProgress).mockResolvedValue(MOCK_PROGRESS());
    const request = deferredProgress();
    vi.mocked(api.saveProgress).mockReturnValue(request.promise);
    const { result } = renderHook(() => useProgress({
      bookId: 'book-1', autoSaveInterval: 200, debounceDelay: 100,
    }));
    await act(async () => {});
    act(() => result.current.updateProgress('last-page', 99));
    await act(async () => { await vi.advanceTimersByTimeAsync(350); });
    expect(api.saveProgress).toHaveBeenCalledTimes(1);
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    const key = 'z-reader-offline-progress:book-1';
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({ cfi: 'last-page' });
    await act(async () => request.resolve(MOCK_PROGRESS({ cfi: 'last-page', percentage: 99 })));
    expect(api.saveProgress).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(key)).toBeNull();
  });

  it('recovers the final page after closing online and losing the request', async () => {
    const key = 'z-reader-offline-progress:book-1';
    const baseVersion = '2026-05-01T00:00:00Z';
    const server = MOCK_PROGRESS({ cfi: 'old', percentage: 10, updated_at: baseVersion });
    vi.mocked(api.getProgress).mockResolvedValue(server);
    const firstSave = deferredProgress();
    let atDispatch: unknown;
    vi.mocked(api.saveProgress).mockImplementationOnce(() => {
      atDispatch = JSON.parse(localStorage.getItem(key) ?? 'null');
      return firstSave.promise;
    }).mockResolvedValueOnce(MOCK_PROGRESS({ cfi: 'final', percentage: 42 }));
    const open = () => renderHook(() => useProgress({ bookId: 'book-1' }));
    const first = open();
    await act(async () => {});
    act(() => {
      first.result.current.updateProgress('final', 42);
      window.dispatchEvent(new Event('pagehide'));
    });
    first.unmount();
    expect(atDispatch).toMatchObject({ cfi: 'final', percentage: 42, expected_updated_at: baseVersion });
    await act(async () => firstSave.reject(new TypeError('Network down')));
    const reopened = open();
    expect(reopened.result.current.progress?.cfi).toBe('final');
    await act(async () => {});
    expect(api.saveProgress).toHaveBeenCalledTimes(2);
    expect(api.saveProgress).toHaveBeenLastCalledWith('book-1', 'final', 42, {
      expectedUpdatedAt: baseVersion, deviceId: expect.any(String),
    });
    expect(localStorage.getItem(key)).toBeNull();
  });

  it('queues a newer position on pagehide while the earlier save is in flight', async () => {
    const baseVersion = '2026-05-01T00:00:00Z';
    const nextVersion = '2026-05-01T00:10:00Z';
    const progressKey = 'z-reader-offline-progress:book-1';
    vi.mocked(api.getProgress).mockResolvedValue(
      MOCK_PROGRESS({ cfi: 'epubcfi(/6/2)', percentage: 10, updated_at: baseVersion }),
    );
    const request = deferredProgress();
    vi.mocked(api.saveProgress)
      .mockReturnValueOnce(request.promise)
      .mockResolvedValueOnce(MOCK_PROGRESS({
        cfi: 'epubcfi(/6/8)', percentage: 40, updated_at: '2026-05-01T00:20:00Z',
      }));
    const { result } = renderHook(() => useProgress({ bookId: 'book-1' }));
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    act(() => {
      result.current.updateProgress('epubcfi(/6/6)', 30);
      result.current.saveNow();
      result.current.updateProgress('epubcfi(/6/8)', 40);
      window.dispatchEvent(new Event('pagehide'));
    });
    expect(api.saveProgress).toHaveBeenCalledTimes(1);
    expect(JSON.parse(localStorage.getItem(progressKey)!)).toMatchObject({
      cfi: 'epubcfi(/6/8)', expected_updated_at: baseVersion,
    });
    await act(async () => {
      request.resolve(MOCK_PROGRESS({
        cfi: 'epubcfi(/6/6)', percentage: 30, updated_at: nextVersion,
      }));
    });
    expect(api.saveProgress).toHaveBeenCalledWith('book-1', 'epubcfi(/6/8)', 40, {
      expectedUpdatedAt: nextVersion,
      deviceId: expect.any(String),
    });
    expect(localStorage.getItem(progressKey)).toBeNull();
  });

  it('preserves the latest position when returning to the shelf during a save', async () => {
    const baseVersion = '2026-05-01T00:00:00Z';
    const nextVersion = '2026-05-01T00:10:00Z';
    const progressKey = 'z-reader-offline-progress:book-1';
    const firstSave = deferredProgress();
    const replay = deferredProgress();
    const newerPosition = MOCK_PROGRESS({
      cfi: 'epubcfi(/6/8)', percentage: 40, updated_at: '2026-05-01T00:20:00Z',
    });
    vi.mocked(api.getProgress).mockResolvedValue(
      MOCK_PROGRESS({ cfi: 'epubcfi(/6/2)', updated_at: baseVersion }),
    );
    vi.mocked(api.saveProgress)
      .mockReturnValueOnce(firstSave.promise)
      .mockReturnValueOnce(replay.promise);

    const reader = renderHook(() => useProgress({ bookId: 'book-1' }));
    await waitFor(() => expect(reader.result.current.isLoading).toBe(false));
    act(() => {
      reader.result.current.updateProgress('epubcfi(/6/6)', 30);
      reader.result.current.saveNow();
      reader.result.current.updateProgress(newerPosition.cfi, newerPosition.percentage);
      reader.result.current.saveNow();
    });
    reader.unmount();

    expect(api.saveProgress).toHaveBeenCalledTimes(1);
    expect(JSON.parse(localStorage.getItem(progressKey) ?? 'null')).toMatchObject({
      cfi: newerPosition.cfi,
      expected_updated_at: baseVersion,
    });
    await act(async () => firstSave.resolve(MOCK_PROGRESS({
      cfi: 'epubcfi(/6/6)', percentage: 30, updated_at: nextVersion,
    })));

    expect(api.saveProgress).toHaveBeenLastCalledWith('book-1', newerPosition.cfi, 40, {
      expectedUpdatedAt: nextVersion,
      deviceId: expect.any(String),
    });
    const reopened = renderHook(() => useProgress({ bookId: 'book-1' }));
    expect(reopened.result.current.progress?.cfi).toBe(newerPosition.cfi);
    await act(async () => replay.resolve(newerPosition));
    expect(localStorage.getItem(progressKey)).toBeNull();
    expect(api.saveProgress).toHaveBeenCalledTimes(2);
  });

  it('refreshes remote progress on focus/visible when updated by another device', async () => {
    localStorage.setItem('z-reader-device-id', 'this-device');
    vi.mocked(api.getProgress)
      .mockResolvedValueOnce(
        MOCK_PROGRESS({
          cfi: 'epubcfi(/6/2)',
          percentage: 10,
          updated_at: '2026-05-01T00:00:00Z',
          device_id: 'this-device',
        }),
      )
      .mockResolvedValueOnce(
        MOCK_PROGRESS({
          cfi: 'epubcfi(/6/4)',
          percentage: 25,
          updated_at: '2026-05-01T01:00:00Z',
          device_id: 'this-device', // same device -> ignored
        }),
      )
      .mockResolvedValueOnce(
        MOCK_PROGRESS({
          cfi: 'epubcfi(/6/12)',
          percentage: 60,
          updated_at: '2026-05-01T02:00:00Z',
          device_id: 'other-device', // newer & other device -> applied
        }),
      );

    const { result } = renderHook(() =>
      useProgress({ bookId: 'book-1', autoSaveInterval: 999999 }),
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.progress?.percentage).toBe(10);

    // Focus returns same-device update -> ignored
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
    });
    expect(result.current.progress?.percentage).toBe(10);

    // Visibility visible returns other-device newer update -> applied
    await act(async () => {
      setDocumentVisibility('visible');
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });
    expect(result.current.progress?.cfi).toBe('epubcfi(/6/12)');
    expect(result.current.progress?.percentage).toBe(60);
  });

  it('skips remote calls when remoteSyncEnabled is false and syncs once re-enabled', async () => {
    vi.mocked(api.getProgress).mockResolvedValue(
      MOCK_PROGRESS({ cfi: 'epubcfi(/6/2)', percentage: 10, updated_at: '2026-05-01T00:00:00Z' }),
    );
    vi.mocked(api.saveProgress).mockResolvedValue(
      MOCK_PROGRESS({ cfi: 'epubcfi(/6/9)', percentage: 45, updated_at: '2026-05-02T00:00:00Z' }),
    );

    const { result, rerender } = renderHook(
      ({ remoteSyncEnabled }) =>
        useProgress({
          bookId: 'book-offline',
          autoSaveInterval: 999999,
          remoteSyncEnabled,
        }),
      { initialProps: { remoteSyncEnabled: false } },
    );

    await act(async () => {
      await Promise.resolve();
    });

    expect(api.getProgress).not.toHaveBeenCalled();
    expect(result.current.isLoading).toBe(false);

    // Saving while offline writes directly to localStorage without hitting the API
    act(() => {
      result.current.updateProgress('epubcfi(/6/9)', 45);
      result.current.saveNow();
    });

    expect(api.saveProgress).not.toHaveBeenCalled();
    expect(localStorage.getItem('z-reader-offline-progress:book-offline')).toContain('epubcfi(/6/9)');
    expect(JSON.parse(localStorage.getItem('z-reader-offline-pending-sync-books')!)).toContain(
      'book-offline',
    );

    // Re-enabling remote sync flushes the pending offline progress queue
    rerender({ remoteSyncEnabled: true });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(api.saveProgress).toHaveBeenCalledWith(
      'book-offline',
      'epubcfi(/6/9)',
      45,
      { createOnly: true, deviceId: expect.any(String) },
    );
  });

  it('degrades gracefully when localStorage getItem, setItem, and removeItem throw', async () => {
    const storageError = new DOMException('Storage is blocked', 'SecurityError');
    const getItemSpy = vi.spyOn(localStorage, 'getItem').mockImplementation(() => {
      throw storageError;
    });
    const setItemSpy = vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw storageError;
    });
    const removeItemSpy = vi.spyOn(localStorage, 'removeItem').mockImplementation(() => {
      throw storageError;
    });

    vi.mocked(api.getProgress).mockResolvedValueOnce(
      MOCK_PROGRESS({
        cfi: '',
        percentage: 0,
      }),
    );
    vi.mocked(api.saveProgress).mockResolvedValue(
      MOCK_PROGRESS({
        cfi: 'epubcfi(/6/10)',
        percentage: 55,
        updated_at: '2026-05-01T02:00:00Z',
      }),
    );

    const { result } = renderHook(() =>
      useProgress({ bookId: 'book-private', autoSaveInterval: 999999 }),
    );

    await act(async () => {
      await Promise.resolve();
    });

    // Empty initial progress exercises safeRemoveStorageItem in rememberServerVersion
    expect(result.current.isLoading).toBe(false);
    expect(result.current.progress).toBeNull();
    expect(getItemSpy).toHaveBeenCalled();
    expect(removeItemSpy).toHaveBeenCalled();

    // Save progress remotely (exercises safeGetStorageItem + safeSetStorageItem + getDeviceId)
    await act(async () => {
      result.current.updateProgress('epubcfi(/6/10)', 55);
      result.current.saveNow();
      await Promise.resolve();
    });
    expect(setItemSpy).toHaveBeenCalled();
    expect(api.saveProgress).toHaveBeenCalledWith(
      'book-private',
      'epubcfi(/6/10)',
      55,
      { createOnly: true, deviceId: expect.any(String) },
    );

    // Focus triggers remote progress refresh cleanly even when localStorage throws
    vi.mocked(api.getProgress).mockResolvedValueOnce(
      MOCK_PROGRESS({
        cfi: 'epubcfi(/6/11)',
        percentage: 62,
        updated_at: '2026-05-01T03:00:00Z',
        device_id: 'other-device',
      }),
    );
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
    });
    expect(result.current.progress).toMatchObject({
      cfi: 'epubcfi(/6/11)',
      percentage: 62,
    });

    await act(async () => {
      result.current.updateProgress('epubcfi(/6/12)', 70);
      window.dispatchEvent(new Event('pagehide'));
    });
    expect(api.saveProgress).toHaveBeenLastCalledWith(
      'book-private',
      'epubcfi(/6/12)',
      70,
      { expectedUpdatedAt: '2026-05-01T03:00:00Z', deviceId: expect.any(String) },
    );
  });

  it('uses session versions for consecutive writes even when storage is disabled', async () => {
    for (const method of ['getItem', 'setItem', 'removeItem'] as const) {
      vi.spyOn(localStorage, method).mockImplementation(() => { throw new Error('blocked'); });
    }
    let server = MOCK_PROGRESS({ cfi: 'start', updated_at: '2026-05-01T00:00:00.123456700Z' });
    vi.mocked(api.getProgress).mockImplementation(async () => server);
    vi.mocked(api.saveProgress).mockImplementation(async (_, cfi, percentage, options) => {
      if (options?.expectedUpdatedAt !== server.updated_at) {
        throw new ApiError('Conflict', 409, { progress: server });
      }
      server = MOCK_PROGRESS({ cfi, percentage, updated_at: `2026-05-01T00:00:00.1234567${percentage}Z` });
      return server;
    });
    const { result } = renderHook(() => useProgress({ bookId: 'book-1' }));
    await act(async () => {});
    for (const percent of [20, 40]) {
      await act(async () => {
        result.current.updateProgress(`page-${percent}`, percent);
        result.current.saveNow();
      });
      expect(server.percentage).toBe(percent);
      expect(result.current.conflict).toBeNull();
    }
  });

  it('never borrows a newer version from a second tab or an ignored same-device focus GET', async () => {
    localStorage.setItem('z-reader-device-id', 'same-device');
    const original = '2026-05-01T00:00:00.123456700Z';
    let server = MOCK_PROGRESS({ cfi: 'start', updated_at: original, device_id: 'same-device' });
    vi.mocked(api.getProgress).mockImplementation(async () => server);
    vi.mocked(api.saveProgress).mockImplementation(async (_, cfi, percentage, options) => {
      if (options?.expectedUpdatedAt !== server.updated_at) {
        throw new ApiError('Conflict', 409, { progress: server });
      }
      server = { ...server, cfi, percentage, updated_at: '2026-05-01T00:01:00.123456701Z' };
      return server;
    });
    const tabA = renderHook(() => useProgress({ bookId: 'book-1' }));
    const tabB = renderHook(() => useProgress({ bookId: 'book-1' }));
    await act(async () => {});
    await act(async () => {
      tabB.result.current.updateProgress('newer', 70);
      tabB.result.current.saveNow();
    });
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    await act(async () => {
      tabA.result.current.updateProgress('stale', 10);
      tabA.result.current.saveNow();
    });
    expect(server.cfi).toBe('newer');
    expect(tabA.result.current.conflict?.local.cfi).toBe('stale');
    tabA.unmount();
    tabB.unmount();
    const reopened = renderHook(() => useProgress({ bookId: 'book-1' }));
    await act(async () => {});
    expect(reopened.result.current.conflict?.remote?.cfi).toBe('newer');
    expect(reopened.result.current.progress?.cfi).toBe('stale');
    act(() => { reopened.result.current.resolveConflict('remote'); });
    expect(reopened.result.current.progress).toMatchObject({ cfi: 'newer', remote: true });
    expect(localStorage.getItem('z-reader-offline-progress:book-1')).toBeNull();
  });

  it('keeps the active edit if a focus request returns after the reader moves', async () => {
    const focus = deferredProgress();
    const original = '2026-01-01T12:00:00.100000002Z';
    vi.mocked(api.getProgress).mockResolvedValueOnce(MOCK_PROGRESS({ cfi: 'a', updated_at: original }))
      .mockReturnValueOnce(focus.promise);
    vi.mocked(api.saveProgress).mockResolvedValue(MOCK_PROGRESS({ cfi: 'b' }));
    const { result } = renderHook(() => useProgress({ bookId: 'book-1' }));
    await act(async () => {});
    act(() => {
      window.dispatchEvent(new Event('focus'));
      result.current.updateProgress('b', 42);
    });
    await act(async () => { focus.resolve(MOCK_PROGRESS({ cfi: 'other', percentage: 80 })); });
    expect(result.current.progress?.cfi).toBe('b');
    await act(async () => { result.current.saveNow(); });
    expect(api.saveProgress).toHaveBeenCalledWith('book-1', 'b', 42, {
      expectedUpdatedAt: original, deviceId: expect.any(String),
    });
  });

  it('handles offline progress updates without throwing when localStorage writes fail', async () => {
    const quotaError = new DOMException('Quota exceeded', 'QuotaExceededError');
    const getItemSpy = vi.spyOn(localStorage, 'getItem').mockImplementation(() => {
      throw quotaError;
    });
    const setItemSpy = vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw quotaError;
    });
    vi.spyOn(localStorage, 'removeItem').mockImplementation(() => {
      throw quotaError;
    });

    const { result } = renderHook(() =>
      useProgress({
        bookId: 'book-quota',
        autoSaveInterval: 999999,
        remoteSyncEnabled: false,
      }),
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.isLoading).toBe(false);

    expect(() => {
      act(() => {
        result.current.updateProgress('epubcfi(/6/14)', 80);
        result.current.saveNow();
      });
    }).not.toThrow();

    expect(getItemSpy).toHaveBeenCalled();
    expect(setItemSpy).toHaveBeenCalled();
    expect(result.current.progress).toMatchObject({
      cfi: 'epubcfi(/6/14)',
      percentage: 80,
      remote: false,
    });
    expect(api.saveProgress).not.toHaveBeenCalled();
  });

  it('cancels a pending debounce timer when saveNow is called', async () => {
    vi.useFakeTimers();
    const { result, rerender } = renderHook(
      ({ interval }: { interval: number }) =>
        useProgress({
          bookId: 'book-debounce-cancel',
          autoSaveInterval: interval,
          remoteSyncEnabled: true,
        }),
      { initialProps: { interval: 5000 } },
    );
    await act(async () => {
      await Promise.resolve();
    });
    act(() => {
      result.current.updateProgress('epubcfi(/6/2)', 15);
      result.current.updateProgress('epubcfi(/6/3)', 20);
    });
    rerender({ interval: 6000 });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });
    act(() => {
      result.current.updateProgress('epubcfi(/6/4)', 25);
      result.current.saveNow();
    });
    expect(api.saveProgress).toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('treats invalid updated_at timestamps as 0 without NaN comparison failures', async () => {
    vi.mocked(api.getProgress)
      .mockResolvedValueOnce({
        book_id: 'book-invalid-date',
        user_id: 'u1',
        cfi: 'zr:v1:sec=0',
        percentage: 10,
        updated_at: 'not-a-date',
        device_id: 'other-device',
      })
      .mockResolvedValueOnce({
        book_id: 'book-invalid-date',
        user_id: 'u1',
        cfi: 'zr:v1:sec=1',
        percentage: 25,
        updated_at: '2026-12-23T00:00:00.000Z',
        device_id: 'other-device',
      });
    const { result } = renderHook(() =>
      useProgress({ bookId: 'book-invalid-date', remoteSyncEnabled: true }),
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.progress?.cfi).toBe('zr:v1:sec=0');
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.progress?.cfi).toBe('zr:v1:sec=1');
  });

  it('skips dynamic import in useShelfProgressSync when queue is empty and replays when populated', async () => {
    const loadReplay = vi.fn(async () => ({ replayProgress }));
    const refresh = vi.fn();
    const queueKey = 'z-reader-offline-pending-sync-books';
    const progressKey = 'z-reader-offline-progress:book-lazy';

    const { result, rerender } = renderHook(
      ({ auth }: { auth: boolean }) => useShelfProgressSync(auth, refresh, loadReplay),
      { initialProps: { auth: true } },
    );
    await act(async () => {});
    act(() => {
      window.dispatchEvent(new Event('online'));
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new StorageEvent('storage', { key: 'unrelated' }));
    });
    await act(async () => {});
    expect(result.current).toEqual({ pending: 0, conflictId: undefined });
    expect(loadReplay).not.toHaveBeenCalled();

    // Queued item while unauthenticated or offline must NOT trigger dynamic import.
    localStorage.setItem(queueKey, JSON.stringify(['book-lazy']));
    localStorage.setItem(
      progressKey,
      JSON.stringify({ cfi: 'zr:v1:sec=3', percentage: 60, expected_updated_at: 'v1' }),
    );
    rerender({ auth: false });
    await act(async () => {});
    expect(result.current.pending).toBe(1);
    expect(loadReplay).not.toHaveBeenCalled();

    const onlineSpy = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    rerender({ auth: true });
    await act(async () => {});
    expect(loadReplay).not.toHaveBeenCalled();

    // Going online with queued items loads replayProgress lazily and retries transient loader errors.
    loadReplay
      .mockRejectedValueOnce(new Error('chunk load failed'))
      .mockResolvedValueOnce({ replayProgress });
    vi.mocked(api.saveProgress).mockResolvedValueOnce(
      MOCK_PROGRESS({ book_id: 'book-lazy', cfi: 'zr:v1:sec=3', percentage: 60 }),
    );
    onlineSpy.mockReturnValue(true);
    await act(async () => {
      window.dispatchEvent(new Event('online'));
    });
    expect(loadReplay).toHaveBeenCalledTimes(1);
    expect(result.current.pending).toBe(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(loadReplay).toHaveBeenCalledTimes(2);
    expect(api.saveProgress).toHaveBeenCalledWith(
      'book-lazy',
      'zr:v1:sec=3',
      60,
      expect.objectContaining({ expectedUpdatedAt: 'v1' }),
    );
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(result.current).toEqual({ pending: 0, conflictId: undefined });
  });
});
