import { StrictMode } from 'react';
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useReadingStats, useReadingStatsSync } from '@/hooks/useReadingStats';
import { authApi } from '@/lib/auth-api';
import { ACCESS_GENERATION_KEY } from '@/lib/library-access';
import { syncReadingStats } from '@/lib/reading-stats';

const send = vi.fn<typeof fetch>();

function uploads() {
  return send.mock.calls.flatMap(([url, options]) => url === '/api/reading-stats'
    ? JSON.parse(String(options?.body)).checkpoints
    : []);
}

function visibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { value: state, writable: true });
  document.dispatchEvent(new Event('visibilitychange'));
}

describe('reading time', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 31, 14, 0, 0));
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    visibility('visible');
    vi.stubGlobal('fetch', send.mockReset().mockImplementation(async () => new Response(null, { status: 204 })));
  });

  afterEach(async () => {
    cleanup();
    await vi.advanceTimersByTimeAsync(0);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('only counts active foreground intervals and splits at a book switch in strict mode', async () => {
    const hook = renderHook(({ book, active }) => useReadingStats(book, active, true), {
      initialProps: { book: 'a', active: false }, wrapper: StrictMode,
    });
    await vi.advanceTimersByTimeAsync(75_000);
    expect(send).not.toHaveBeenCalled();
    hook.rerender({ book: 'a', active: true });
    await vi.advanceTimersByTimeAsync(4000);
    window.dispatchEvent(new Event('blur'));
    await vi.advanceTimersByTimeAsync(300_000);
    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(2000);
    visibility('hidden');
    await vi.advanceTimersByTimeAsync(300_000);
    visibility('visible');
    await vi.advanceTimersByTimeAsync(5000);
    hook.rerender({ book: 'b', active: true });
    await vi.advanceTimersByTimeAsync(7000);
    hook.unmount();
    await vi.advanceTimersByTimeAsync(0);
    expect(uploads()).toMatchObject([
      { book_id: 'a', duration_ms: 4000 },
      { book_id: 'a', duration_ms: 6000 },
      { book_id: 'a', duration_ms: 11000 },
      { book_id: 'b', duration_ms: 7000 },
    ]);
  });

  it('uses Web Crypto for session IDs on LAN hosts without randomUUID', async () => {
    vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) });
    const hook = renderHook(() => useReadingStats('a', true, true));
    await vi.advanceTimersByTimeAsync(2000);
    hook.unmount();
    await vi.advanceTimersByTimeAsync(0);
    expect(uploads()[0].session_id).toMatch(/^[a-f0-9]{32}$/);
  });

  it('caps idle time and resumes on keyboard input without backfilling the gap', async () => {
    const hook = renderHook(() => useReadingStats('a', true, true), { wrapper: StrictMode });
    await vi.advanceTimersByTimeAsync(600_000);
    expect(uploads().at(-1)).toMatchObject({ duration_ms: 120_000 });
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
    await vi.advanceTimersByTimeAsync(8000);
    hook.unmount();
    await vi.advanceTimersByTimeAsync(0);
    expect(uploads().at(-1)).toMatchObject({ duration_ms: 128_000 });
    expect(new Set(uploads().map(p => p.session_id)).size).toBe(1);
  });

  it('splits local midnight offline and retries the same checkpoints from the shelf', async () => {
    vi.setSystemTime(new Date(2026, 11, 31, 23, 59, 56));
    const reader = renderHook(() => useReadingStats('a', true, false));
    await vi.advanceTimersByTimeAsync(9000);
    reader.unmount();
    expect(send).not.toHaveBeenCalled();
    send.mockRejectedValueOnce(new TypeError('network'));
    const shelf = renderHook(() => useReadingStatsSync(true));
    await vi.advanceTimersByTimeAsync(0);
    expect(uploads()).toMatchObject([
      { day: '2026-12-31', book_id: 'a', duration_ms: 4000 },
      { day: '2027-01-01', book_id: 'a', duration_ms: 5000 },
    ]);
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);
    expect(uploads().slice(2)).toEqual(uploads().slice(0, 2));
    shelf.unmount();
    await syncReadingStats(null);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('retries an interrupted pause without adding time while inactive', async () => {
    const hook = renderHook(active => useReadingStats('a', active, true), { initialProps: true });
    await vi.advanceTimersByTimeAsync(5000);
    send.mockRejectedValueOnce(new TypeError('network'));
    hook.rerender(false);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(uploads()).toMatchObject([{ duration_ms: 5000 }, { duration_ms: 5000 }]);
    expect(uploads()[0].session_id).toBe(uploads()[1].session_id);
  });

  it('restoring authentication preserves idle status and the offline session', async () => {
    const hook = renderHook(auth => useReadingStats('a', true, auth), { initialProps: false });
    await vi.advanceTimersByTimeAsync(180_000);
    hook.rerender(true);
    await vi.advanceTimersByTimeAsync(180_000);
    expect(uploads()).toMatchObject([{ book_id: 'a', duration_ms: 120_000 }]);
  });

  it('keeps new time when an earlier upload completes after pagehide', async () => {
    const { promise, resolve } = Promise.withResolvers<Response>();
    send.mockReturnValueOnce(promise);
    renderHook(() => useReadingStats('a', true, true));
    await vi.advanceTimersByTimeAsync(65_000);
    window.dispatchEvent(new Event('pagehide'));
    expect(send).toHaveBeenCalledTimes(1);
    resolve(new Response(null, { status: 204 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(uploads().at(-1)).toMatchObject({ book_id: 'a', duration_ms: 65_000 });
  });

  it('does not send previous generation checkpoints after a rotation or logout', async () => {
    const reader = renderHook(() => useReadingStats('old', true, false));
    await vi.advanceTimersByTimeAsync(20_000);
    localStorage.setItem(ACCESS_GENERATION_KEY, 'next');
    reader.unmount();
    renderHook(() => useReadingStatsSync(true));
    const current = renderHook(() => useReadingStats('current', true, false));
    await vi.advanceTimersByTimeAsync(20_000);
    await authApi.logout();
    current.unmount();
    localStorage.removeItem(ACCESS_GENERATION_KEY);
    await syncReadingStats(null);
    expect(uploads()).toEqual([]);
  });
});
