import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useTTSVoices } from '@/hooks/useTTSVoices';
import { handleAuthResponse } from '@/lib/api';
import { setAccessGeneration } from '@/lib/library-access';
import { deferred } from '@/test/deferred';

vi.mock('@/lib/api', () => ({
  getAuthHeaders: () => ({}),
  handleAuthResponse: vi.fn(),
}));

describe('voice loading on demand', () => {
  afterEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('keeps built-in voices available and fetches once after controls are requested', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify([])));
    vi.stubGlobal('fetch', fetchMock);
    const { result, rerender } = renderHook(
      ({ enabled }) => useTTSVoices('zh-CN-XiaoxiaoNeural', enabled),
      { initialProps: { enabled: false } },
    );
    await act(async () => {});
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.current.voices.length).toBeGreaterThan(0);
    rerender({ enabled: true });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(result.current.voicesLoading).toBe(false));
    expect(fetchMock).toHaveBeenCalledWith('/api/voices', expect.objectContaining({
      credentials: 'same-origin', redirect: 'error',
    }));
    rerender({ enabled: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('allows a single attempt to use the server voice-list budget', async () => {
    vi.useFakeTimers();
    const voices = [{ ShortName: 'zh-CN-ProviderNeural', Locale: 'zh-CN' }];
    const fetchMock = vi.fn<typeof fetch>((_url, init) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(new Response(JSON.stringify(voices))), 29_000);
      init?.signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(new DOMException('Aborted', 'AbortError'));
      }, { once: true });
    }));
    vi.stubGlobal('fetch', fetchMock);
    const { result } = renderHook(() => useTTSVoices('zh-CN-XiaoxiaoNeural', true));

    await act(() => vi.advanceTimersByTimeAsync(29_000));
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(result.current.voicesLoading).toBe(false);
    expect(result.current.voicesError).toBeNull();
    expect(result.current.voices).toContainEqual(expect.objectContaining(voices[0]));
  });

  it('starts a fresh load after Strict Mode cleanup and ignores the cancelled request', async () => {
    const previous = deferred<Response>();
    const current = deferred<Response>();
    const fetchMock = vi.fn<typeof fetch>()
      .mockReturnValueOnce(previous.promise)
      .mockReturnValueOnce(current.promise);
    vi.stubGlobal('fetch', fetchMock);
    const { result } = renderHook(() => useTTSVoices('zh-CN-XiaoxiaoNeural', true), {
      reactStrictMode: true,
    });

    try {
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
      expect(fetchMock.mock.calls[1][1]?.signal?.aborted).toBe(false);
      const activeLoad = result.current.loadVoices();
      await act(async () => { previous.reject(new Error('late failure')); });
      expect(result.current.voicesLoading).toBe(true);
      expect(result.current.loadVoices()).toBe(activeLoad);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await act(async () => { current.resolve(new Response('[]')); });
      expect(result.current.voicesLoading).toBe(false);
      expect(result.current.voicesError).toBeNull();
    } finally {
      previous.resolve(new Response('[]'));
      current.resolve(new Response('[]'));
    }
  });

  it.each([401, 403, 404])('discards the error body without retrying HTTP %d', async status => {
    const response = new Response('error', { status });
    const cancel = vi.spyOn(response.body!, 'cancel');
    const request = vi.fn().mockResolvedValue(response);
    vi.stubGlobal('fetch', request);
    const { result } = renderHook(() => useTTSVoices('preferred'));
    await act(() => result.current.loadVoices());
    expect(request).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
    expect(result.current.voicesLoading).toBe(false);
    if (status === 401) {
      expect(handleAuthResponse).toHaveBeenCalledWith(response, null);
      expect(result.current.voicesError).toBeNull();
    } else {
      expect(result.current.voicesError).toContain('已保留');
    }
  });

  it('cancels a stale error response before handling authentication', async () => {
    const pending = deferred<Response>();
    vi.stubGlobal('fetch', vi.fn(() => pending.promise));
    const { result } = renderHook(() => useTTSVoices('preferred', true));
    const stale = new Response('error', { status: 401 });
    const cancel = vi.spyOn(stale.body!, 'cancel');
    setAccessGeneration('new');
    await act(async () => { pending.resolve(stale); });
    expect(handleAuthResponse).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
    expect(result.current.voicesLoading).toBe(false);
  });

  it('preserves working voices if the next response is not a list', async () => {
    const voice = { ShortName: 'provider', Locale: 'zh-CN' };
    const request = vi.fn()
      .mockResolvedValueOnce(Response.json([voice]))
      .mockResolvedValueOnce(Response.json(null));
    vi.stubGlobal('fetch', request);
    const { result } = renderHook(() => useTTSVoices('preferred'));
    await act(() => result.current.loadVoices());
    await act(() => result.current.loadVoices());
    expect(request).toHaveBeenCalledTimes(2);
    expect(result.current.voicesError).toContain('已保留');
    expect(result.current.voices).toContainEqual(expect.objectContaining(voice));
  });

  it('honours Retry-After and ignores a timed-out attempt that still resolves', async () => {
    vi.useFakeTimers();
    const late = deferred<Response>();
    const request = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '3' } }))
      .mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce(Response.json([{ ShortName: 'active' }]));
    vi.stubGlobal('fetch', request);
    const { result } = renderHook(() => useTTSVoices('preferred', true));
    await act(() => vi.advanceTimersByTimeAsync(2_999));
    expect(request).toHaveBeenCalledOnce();
    await act(() => vi.advanceTimersByTimeAsync(35_001));
    expect(request).toHaveBeenCalledTimes(2);
    await act(async () => { late.resolve(Response.json([{ ShortName: 'stale' }])); });
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(request).toHaveBeenCalledTimes(3);
    expect(result.current.voices).toContainEqual(expect.objectContaining({ ShortName: 'active' }));
    expect(result.current.voices).not.toContainEqual(expect.objectContaining({ ShortName: 'stale' }));
    expect(result.current.voicesLoading).toBe(false);
  });

  it('clears the voice retry timer when the reader closes during backoff', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
    vi.stubGlobal('fetch', fetchMock);
    const { result, unmount } = renderHook(() => useTTSVoices('zh-CN-XiaoxiaoNeural'));
    let load!: Promise<void>;
    await act(async () => { load = result.current.loadVoices(); });

    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
    await load;
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('aborts an in-flight voice request when the reader closes', async () => {
    let signal: AbortSignal | undefined;
    vi.stubGlobal('fetch', vi.fn((_url, init) => {
      signal = init.signal;
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      });
    }));
    const { unmount } = renderHook(() => useTTSVoices('zh-CN-XiaoxiaoNeural', true));
    await waitFor(() => expect(signal).toBeDefined());
    unmount();
    expect(signal?.aborted).toBe(true);
  });
});
