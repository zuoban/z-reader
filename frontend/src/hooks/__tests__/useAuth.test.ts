import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { clearAuthCache, useAuth, warmAuthCheck } from '@/hooks/useAuth';
import { ApiError, AUTH_EXPIRED_EVENT, authApi } from '@/lib/auth-api';
import {
  ACCESS_GENERATION_KEY,
  recentSearchesKey,
  registerAuthCacheReset,
} from '@/lib/library-access';

const routerPush = vi.fn();
const routerReplace = vi.fn();
const clearCoverUrlCache = vi.fn();

vi.mock('@/lib/navigation', () => ({
  useAppNavigation: () => ({
    push: routerPush,
    replace: routerReplace,
  }),
}));

vi.mock('@/lib/auth-api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth-api')>();
  return {
    ...actual,
    authApi: {
      verify: vi.fn(),
      login: vi.fn(),
      logout: vi.fn(),
    },
  };
});

describe('useAuth', () => {
  let unregisterReset: (() => void) | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    clearAuthCache();
    unregisterReset = registerAuthCacheReset(clearCoverUrlCache);
    vi.useFakeTimers();
  });

  afterEach(() => {
    unregisterReset?.();
    vi.useRealTimers();
  });

  async function flushAuthCheck() {
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
  }

  it.each([true, false])(
    'authenticates on verify with password_required=%s',
    async (passwordRequired) => {
      vi.mocked(authApi.verify).mockResolvedValue({
        valid: true,
        password_required: passwordRequired,
        tts_provider: passwordRequired ? 'custom' : 'disabled',
      });

      const { result } = renderHook(() => useAuth());

      expect(result.current.isLoading).toBe(true);
      expect(result.current.authStatus).toBe('loading');

      await flushAuthCheck();

      expect(authApi.verify).toHaveBeenCalledTimes(1);
      expect(result.current.isLoading).toBe(false);
      expect(result.current.isAuthenticated).toBe(true);
      expect(result.current.isOffline).toBe(false);
      expect(result.current.authStatus).toBe('authenticated');
      expect(result.current.passwordRequired).toBe(passwordRequired);
      expect(result.current.ttsProvider).toBe(passwordRequired ? 'custom' : 'disabled');
      expect(clearCoverUrlCache).not.toHaveBeenCalled();
    },
  );

  it('forgets tab-local search history on access changes in another tab', async () => {
    vi.mocked(authApi.verify).mockResolvedValue({ valid: true, password_required: true });
    const { result } = renderHook(() => useAuth());
    await flushAuthCheck();
    const key = recentSearchesKey('old');
    sessionStorage.setItem(key, 'old history');
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', {
        key: ACCESS_GENERATION_KEY, oldValue: 'old', newValue: 'new',
      }));
    });
    expect(sessionStorage.getItem(key)).toBeNull();
    expect(result.current.isAuthenticated).toBe(false);
  });

  it('ignores cross-tab initial sign-in (null -> generation) and stale checkAuth results', async () => {
    let resolveFirst!: (val: { valid: boolean; password_required: boolean }) => void;
    let rejectSecond!: (err: unknown) => void;
    vi.mocked(authApi.verify)
      .mockImplementationOnce(() => new Promise((r) => { resolveFirst = r; }))
      .mockImplementationOnce(() => new Promise((_, rej) => { rejectSecond = rej; }))
      .mockResolvedValueOnce({ valid: true, password_required: false });

    const { result } = renderHook(() => useAuth());
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
    let staleRejectPromise!: Promise<string>;
    act(() => {
      staleRejectPromise = result.current.checkAuth();
    });
    await act(async () => {
      await result.current.checkAuth();
    });
    await act(async () => {
      resolveFirst({ valid: true, password_required: true });
      rejectSecond(new Error('stale failure'));
      await staleRejectPromise;
    });
    expect(result.current.isAuthenticated).toBe(true);
    expect(result.current.passwordRequired).toBe(false);

    act(() => {
      window.dispatchEvent(new StorageEvent('storage', {
        key: ACCESS_GENERATION_KEY, oldValue: null, newValue: 'fresh-tab',
      }));
    });
    expect(result.current.isAuthenticated).toBe(true);
  });

  it('clears cover cache and marks unauthenticated on HTTP 401', async () => {
    vi.mocked(authApi.verify).mockRejectedValue(new ApiError('Unauthorized', 401));

    const { result } = renderHook(() => useAuth());
    await flushAuthCheck();

    expect(clearCoverUrlCache).toHaveBeenCalledTimes(1);
    expect(result.current.isLoading).toBe(false);
    expect(result.current.isAuthenticated).toBe(false);
    expect(result.current.isOffline).toBe(false);
    expect(result.current.authStatus).toBe('unauthenticated');
  });

  it('marks offline without clearing cover cache on network errors', async () => {
    vi.mocked(authApi.verify).mockRejectedValue(new Error('Failed to fetch'));

    const { result } = renderHook(() => useAuth());
    await flushAuthCheck();

    expect(clearCoverUrlCache).not.toHaveBeenCalled();
    expect(result.current.isLoading).toBe(false);
    expect(result.current.isAuthenticated).toBe(false);
    expect(result.current.isOffline).toBe(true);
    expect(result.current.authStatus).toBe('offline');
  });

  it('marks offline without clearing cover cache on non-401 API errors', async () => {
    vi.mocked(authApi.verify).mockRejectedValue(new ApiError('Service Unavailable', 503));

    const { result } = renderHook(() => useAuth());
    await flushAuthCheck();

    expect(clearCoverUrlCache).not.toHaveBeenCalled();
    expect(result.current.isOffline).toBe(true);
    expect(result.current.authStatus).toBe('offline');
  });

  it('handles AUTH_EXPIRED_EVENT and redirects to /login when redirectOnExpire is true', async () => {
    vi.mocked(authApi.verify).mockResolvedValue({
      valid: true,
      password_required: true,
    });

    const { result } = renderHook(() => useAuth({ redirectOnExpire: true }));
    await flushAuthCheck();
    expect(result.current.isAuthenticated).toBe(true);

    act(() => {
      window.dispatchEvent(new Event(AUTH_EXPIRED_EVENT));
    });

    expect(clearCoverUrlCache).toHaveBeenCalledTimes(1);
    expect(result.current.isAuthenticated).toBe(false);
    expect(result.current.authStatus).toBe('unauthenticated');
    expect(routerPush).toHaveBeenCalledWith('/login');
  });

  it('handles AUTH_EXPIRED_EVENT without redirecting when redirectOnExpire is false', async () => {
    vi.mocked(authApi.verify).mockResolvedValue({
      valid: true,
      password_required: true,
    });

    const { result } = renderHook(() => useAuth({ redirectOnExpire: false }));
    await flushAuthCheck();
    expect(result.current.isAuthenticated).toBe(true);

    act(() => {
      window.dispatchEvent(new Event(AUTH_EXPIRED_EVENT));
    });

    expect(clearCoverUrlCache).toHaveBeenCalledTimes(1);
    expect(result.current.isAuthenticated).toBe(false);
    expect(result.current.authStatus).toBe('unauthenticated');
    expect(routerPush).not.toHaveBeenCalled();
  });

  it('logs in and replaces route with /shelf', async () => {
    vi.mocked(authApi.verify).mockRejectedValue(new ApiError('Unauthorized', 401));
    vi.mocked(authApi.login).mockResolvedValue({
      valid: true,
      password_required: true,
    });

    const { result } = renderHook(() => useAuth());
    await flushAuthCheck();

    await act(async () => {
      await result.current.login('secret-pass');
    });

    expect(authApi.login).toHaveBeenCalledWith('secret-pass');
    expect(routerReplace).toHaveBeenCalledWith('/shelf');
  });

  it('logs out, clears cover cache, updates status, and replaces route with /login', async () => {
    vi.mocked(authApi.verify).mockResolvedValue({
      valid: true,
      password_required: true,
    });
    vi.mocked(authApi.logout).mockResolvedValue();

    const { result } = renderHook(() => useAuth());
    await flushAuthCheck();
    expect(result.current.isAuthenticated).toBe(true);

    await act(async () => {
      await result.current.logout();
    });

    expect(authApi.logout).toHaveBeenCalledTimes(1);
    expect(clearCoverUrlCache).toHaveBeenCalledTimes(1);
    expect(result.current.isAuthenticated).toBe(false);
    expect(result.current.authStatus).toBe('unauthenticated');
    expect(routerReplace).toHaveBeenCalledWith('/login');
  });

  it('recovers from offline state when checkAuth succeeds later', async () => {
    vi.mocked(authApi.verify)
      .mockRejectedValueOnce(new Error('Offline'))
      .mockResolvedValueOnce({
        valid: true,
        password_required: false,
      });

    const { result } = renderHook(() => useAuth());
    await flushAuthCheck();

    expect(result.current.isOffline).toBe(true);
    expect(result.current.authStatus).toBe('offline');

    let status: string | undefined;
    await act(async () => {
      status = await result.current.checkAuth();
    });

    expect(status).toBe('authenticated');
    expect(result.current.isOffline).toBe(false);
    expect(result.current.isAuthenticated).toBe(true);
    expect(result.current.authStatus).toBe('authenticated');
    expect(result.current.passwordRequired).toBe(false);
  });

  it('cancels pending initial verify timer on unmount', () => {
    vi.mocked(authApi.verify).mockResolvedValue({
      valid: true,
      password_required: true,
    });

    const { unmount } = renderHook(() => useAuth());
    unmount();

    vi.runAllTimers();
    expect(authApi.verify).not.toHaveBeenCalled();
  });

  it('reuses recent verified auth state on remount while revalidating in background', async () => {
    vi.mocked(authApi.verify).mockResolvedValue({
      valid: true,
      password_required: false,
    });

    const first = renderHook(() => useAuth());
    await flushAuthCheck();
    first.unmount();

    const second = renderHook(() => useAuth());
    expect(second.result.current.isLoading).toBe(false);
    expect(second.result.current.isAuthenticated).toBe(true);
    expect(second.result.current.passwordRequired).toBe(false);

    await flushAuthCheck();
    expect(authApi.verify).toHaveBeenCalledTimes(2);
  });

  it('reuses a warmed boot verify promise without issuing a duplicate request', async () => {
    let resolveVerify!: (val: { valid: boolean; password_required: boolean; tts_provider: 'custom' }) => void;
    vi.mocked(authApi.verify).mockImplementationOnce(
      () => new Promise((resolve) => { resolveVerify = resolve; }),
    );

    warmAuthCheck();
    warmAuthCheck();
    expect(authApi.verify).toHaveBeenCalledTimes(1);

    const { result } = renderHook(() => useAuth());
    expect(result.current.isLoading).toBe(true);

    await act(async () => {
      resolveVerify({ valid: true, password_required: false, tts_provider: 'custom' });
      await vi.runOnlyPendingTimersAsync();
    });

    expect(authApi.verify).toHaveBeenCalledTimes(1);
    expect(result.current.isAuthenticated).toBe(true);
    expect(result.current.passwordRequired).toBe(false);
    expect(result.current.ttsProvider).toBe('custom');
  });

  it('handles warmAuthCheck rejection and invalidates expired or cross-generation cached auth', async () => {
    vi.mocked(authApi.verify).mockRejectedValueOnce(new Error('warm failed'));
    warmAuthCheck();
    await act(async () => {
      await Promise.resolve();
    });
    expect(authApi.verify).toHaveBeenCalledTimes(1);

    clearAuthCache();
    vi.mocked(authApi.verify).mockResolvedValue({
      valid: true,
      password_required: false,
    });
    const first = renderHook(() => useAuth());
    await flushAuthCheck();
    first.unmount();

    // Expire TTL (> 60s) so remount starts in loading state again.
    vi.advanceTimersByTime(65_000);
    const afterExpiry = renderHook(() => useAuth());
    expect(afterExpiry.result.current.isLoading).toBe(true);
    await flushAuthCheck();
    afterExpiry.unmount();

    // Rotate access generation so cached auth is invalidated.
    localStorage.setItem(ACCESS_GENERATION_KEY, 'rotated-gen');
    const afterRotation = renderHook(() => useAuth());
    expect(afterRotation.result.current.isLoading).toBe(true);
    afterRotation.unmount();
    localStorage.removeItem(ACCESS_GENERATION_KEY);
  });
});
