import React from 'react';
import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearCoverUrlCache,
  getCoverCacheSizeForTests,
  scheduleCoverFetch,
  useCoverUrl,
} from '@/hooks/useCoverUrl';
import { api } from '@/lib/api';
import { deferred } from '@/test/deferred';

vi.mock('@/lib/api', () => ({
  api: {
    fetchCover: vi.fn(),
  },
}));

type ObserverInstance = {
  callback: IntersectionObserverCallback;
  elements: Element[];
  options?: IntersectionObserverInit;
  observe: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
  unobserve: ReturnType<typeof vi.fn>;
  trigger: (isIntersecting: boolean) => void;
};

let observers: ObserverInstance[] = [];

function installIntersectionObserverMock() {
  observers = [];
  class MockIntersectionObserver implements IntersectionObserver {
    readonly root = null;
    readonly rootMargin: string;
    readonly thresholds = [0];
    readonly callback: IntersectionObserverCallback;
    readonly elements: Element[] = [];
    readonly options?: IntersectionObserverInit;
    observe = vi.fn((el: Element) => {
      this.elements.push(el);
    });
    unobserve = vi.fn((el: Element) => {
      const index = this.elements.indexOf(el);
      if (index >= 0) this.elements.splice(index, 1);
    });
    disconnect = vi.fn();
    takeRecords = vi.fn(() => []);

    constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
      this.callback = callback;
      this.options = options;
      this.rootMargin = options?.rootMargin ?? '';
      observers.push(this);
    }

    trigger(isIntersecting: boolean) {
      const target = this.elements[0] ?? document.createElement('div');
      this.callback(
        [{ isIntersecting, target } as IntersectionObserverEntry],
        this,
      );
    }

    triggerElement(target: Element, isIntersecting: boolean) {
      this.callback(
        [{ isIntersecting, target } as IntersectionObserverEntry],
        this,
      );
    }
  }

  vi.stubGlobal('IntersectionObserver', MockIntersectionObserver);
}

function CoverProbe({
  bookId,
  coverVersion,
  size,
  enabled = true,
}: {
  bookId: string;
  coverVersion?: string;
  size?: 'thumb';
  enabled?: boolean;
}) {
  const { coverUrl, ref } = useCoverUrl(bookId, coverVersion, size, enabled);
  return React.createElement(
    'div',
    { ref, 'data-testid': 'cover-probe', 'data-cover-url': coverUrl ?? '' },
    coverUrl ?? 'empty',
  );
}

describe('cover fetch queue', () => {
  afterEach(() => {
    clearCoverUrlCache();
  });

  it('cancels a queued job before it starts', async () => {
    const slow = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          window.setTimeout(resolve, 50);
        })
    );

    // Saturate the concurrency pool with long jobs.
    const blockers = Array.from({ length: 6 }, () =>
      scheduleCoverFetch(async () => {
        await new Promise((resolve) => window.setTimeout(resolve, 80));
      })
    );

    const cancelQueued = scheduleCoverFetch(async () => {
      slow();
    });
    cancelQueued();

    await new Promise((resolve) => window.setTimeout(resolve, 120));
    blockers.forEach((cancel) => cancel());

    expect(slow).not.toHaveBeenCalled();
  });

  it('aborts an in-flight fetch via signal', async () => {
    let sawAbort = false;

    const cancel = scheduleCoverFetch(async (signal) => {
      await new Promise<void>((resolve) => {
        const timer = window.setTimeout(resolve, 200);
        signal.addEventListener('abort', () => {
          sawAbort = true;
          window.clearTimeout(timer);
          resolve();
        });
      });
    });

    await new Promise((resolve) => window.setTimeout(resolve, 10));
    cancel();
    await new Promise((resolve) => window.setTimeout(resolve, 30));

    expect(sawAbort).toBe(true);
  });

  it('swallows fetch errors and continues processing subsequent queued jobs', async () => {
    const nextJob = vi.fn(async () => {});

    scheduleCoverFetch(async () => {
      throw new Error('network failed');
    });
    scheduleCoverFetch(nextJob);

    await new Promise((resolve) => window.setTimeout(resolve, 20));
    expect(nextJob).toHaveBeenCalledTimes(1);
  });

  it('tracks cache size after clear', () => {
    expect(getCoverCacheSizeForTests()).toBe(0);
    clearCoverUrlCache();
    expect(getCoverCacheSizeForTests()).toBe(0);
  });
});

describe('useCoverUrl hook', () => {
  let blobCounter = 0;
  let createObjectURLSpy: ReturnType<typeof vi.fn>;
  let revokeObjectURLSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    blobCounter = 0;
    createObjectURLSpy = vi.fn(() => `blob:cover-${++blobCounter}`);
    revokeObjectURLSpy = vi.fn();
    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: createObjectURLSpy,
      revokeObjectURL: revokeObjectURLSpy,
    });
    installIntersectionObserverMock();
  });

  afterEach(() => {
    cleanup();
    clearCoverUrlCache();
    vi.unstubAllGlobals();
  });

  it('does not observe or fetch when ref is not attached', () => {
    const { result } = renderHook(() => useCoverUrl('book-unattached'));
    expect(result.current.coverUrl).toBeNull();
    expect(observers).toHaveLength(0);
    expect(api.fetchCover).not.toHaveBeenCalled();
  });

  it('lazy-loads thumb and full covers when intersecting and serves cache hits immediately', async () => {
    vi.mocked(api.fetchCover)
      .mockResolvedValueOnce(new Blob(['thumb-img']))
      .mockResolvedValueOnce(new Blob(['full-img']));

    const { unmount } = render(
      React.createElement(CoverProbe, { bookId: 'book-1', coverVersion: 'v1', size: 'thumb' }),
    );

    expect(screen.getByTestId('cover-probe')).toHaveTextContent('empty');
    expect(observers).toHaveLength(1);
    expect(observers[0].options?.rootMargin).toBe('240px 0px');
    expect(api.fetchCover).not.toHaveBeenCalled();

    await act(async () => {
      observers[0].trigger(true);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(api.fetchCover).toHaveBeenCalledWith('book-1', 'thumb', expect.any(AbortSignal), 'v1');
    expect(screen.getByTestId('cover-probe')).toHaveTextContent('blob:cover-1');
    expect(getCoverCacheSizeForTests()).toBe(1);
    unmount();

    // Remounting with the same key hits cache without observing or fetching
    const prevObserverCount = observers.length;
    const remount = render(
      React.createElement(CoverProbe, { bookId: 'book-1', coverVersion: 'v1', size: 'thumb' }),
    );
    expect(screen.getByTestId('cover-probe')).toHaveTextContent('blob:cover-1');
    expect(observers).toHaveLength(prevObserverCount);
    expect(api.fetchCover).toHaveBeenCalledTimes(1);
    remount.unmount();

    // Full-size request for the same book coexists with cached thumb without revoking it
    const fullRender = render(
      React.createElement(CoverProbe, { bookId: 'book-1', coverVersion: 'v1' }),
    );
    await act(async () => {
      observers[observers.length - 1].trigger(true);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(api.fetchCover).toHaveBeenLastCalledWith('book-1', undefined, expect.any(AbortSignal), 'v1');
    expect(screen.getByTestId('cover-probe')).toHaveTextContent('blob:cover-2');
    expect(revokeObjectURLSpy).not.toHaveBeenCalledWith('blob:cover-1');
    expect(getCoverCacheSizeForTests()).toBe(2);
    fullRender.unmount();

    // Thumb entry is still cached and served immediately without refetching
    const thumbAgain = render(
      React.createElement(CoverProbe, { bookId: 'book-1', coverVersion: 'v1', size: 'thumb' }),
    );
    expect(screen.getByTestId('cover-probe')).toHaveTextContent('blob:cover-1');
    expect(api.fetchCover).toHaveBeenCalledTimes(2);
    thumbAgain.unmount();
  });

  it('deduplicates inflight fetches when intersecting multiple times', async () => {
    let resolveFetch!: (blob: Blob | null) => void;
    vi.mocked(api.fetchCover).mockImplementation(
      () => new Promise<Blob | null>((resolve) => {
        resolveFetch = resolve;
      }),
    );

    render(React.createElement(CoverProbe, { bookId: 'book-dedup', size: 'thumb' }));

    act(() => {
      observers[0].trigger(true);
      observers[0].trigger(true);
    });

    expect(api.fetchCover).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFetch(new Blob(['img']));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByTestId('cover-probe')).toHaveTextContent('blob:cover-1');
  });

  it('aborts fetch when leaving viewport early and retries on re-entry', async () => {
    let capturedSignal: AbortSignal | undefined;
    let resolveFirst!: (blob: Blob | null) => void;

    vi.mocked(api.fetchCover)
      .mockImplementationOnce((_id, _size, signal) => {
        capturedSignal = signal;
        return new Promise<Blob | null>((resolve) => {
          resolveFirst = resolve;
        });
      })
      .mockResolvedValueOnce(new Blob(['retry-img']));

    render(React.createElement(CoverProbe, { bookId: 'book-leave' }));

    act(() => {
      observers[0].trigger(true);
    });
    expect(api.fetchCover).toHaveBeenCalledTimes(1);

    // Leave viewport before first fetch resolves -> aborts
    act(() => {
      observers[0].trigger(false);
    });
    expect(capturedSignal?.aborted).toBe(true);

    // Resolving the aborted fetch should not set coverUrl
    await act(async () => {
      resolveFirst(new Blob(['stale-img']));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId('cover-probe')).toHaveTextContent('empty');

    // Re-entering viewport triggers a fresh fetch
    await act(async () => {
      observers[0].trigger(true);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(api.fetchCover).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('cover-probe')).toHaveTextContent('blob:cover-1');
  });

  it('keeps the replacement fetch pending when an aborted fetch settles late', async () => {
    const abandoned = deferred<Blob | null>();
    const replacement = deferred<Blob | null>();
    const fetchCover = vi.mocked(api.fetchCover)
      .mockResolvedValue(null)
      .mockReturnValueOnce(abandoned.promise)
      .mockReturnValueOnce(replacement.promise);

    render(React.createElement(CoverProbe, { bookId: 'book-fast-scroll' }));

    act(() => {
      observers[0].trigger(true);
      observers[0].trigger(false);
      observers[0].trigger(true);
    });
    expect(fetchCover).toHaveBeenCalledTimes(2);
    expect(fetchCover.mock.calls[0][2]?.aborted).toBe(true);

    await act(async () => {
      abandoned.resolve(new Blob(['stale']));
    });
    expect(createObjectURLSpy).not.toHaveBeenCalled();

    act(() => observers[0].trigger(true));
    expect(fetchCover).toHaveBeenCalledTimes(2);

    await act(async () => {
      replacement.resolve(new Blob(['fresh']));
    });
    expect(screen.getByTestId('cover-probe')).toHaveTextContent('blob:cover-1');
  });

  it('caches missing cover (null) across remounts while retrying transient rejections', async () => {
    vi.mocked(api.fetchCover)
      .mockRejectedValueOnce(new Error('temporary error'))
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(new Blob(['uploaded']));

    const firstRender = render(React.createElement(CoverProbe, { bookId: 'book-retry' }));

    // Transient rejection is not cached and retries on next intersection
    await act(async () => {
      observers[0].trigger(true);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId('cover-probe')).toHaveTextContent('empty');
    expect(getCoverCacheSizeForTests()).toBe(0);

    // Definitive missing cover (null) is cached for this cacheKey
    await act(async () => {
      observers[0].trigger(true);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId('cover-probe')).toHaveTextContent('empty');
    expect(api.fetchCover).toHaveBeenCalledTimes(2);
    firstRender.unmount();

    // Remounting with the same key does not observe or refetch
    const observerCountAfterFirst = observers.length;
    const secondRender = render(React.createElement(CoverProbe, { bookId: 'book-retry' }));
    expect(observers).toHaveLength(observerCountAfterFirst);
    expect(api.fetchCover).toHaveBeenCalledTimes(2);
    secondRender.unmount();

    // New coverVersion invalidates the missing cache key and fetches the uploaded cover
    render(React.createElement(CoverProbe, { bookId: 'book-retry', coverVersion: 'v2' }));
    await act(async () => {
      observers[observers.length - 1].trigger(true);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId('cover-probe')).toHaveTextContent('blob:cover-1');
    expect(api.fetchCover).toHaveBeenCalledTimes(3);
  });

  it('shares one IntersectionObserver across concurrent cards and skips observation when disabled', async () => {
    vi.mocked(api.fetchCover).mockResolvedValue(new Blob(['img']));

    const { unmount } = render(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(CoverProbe, { bookId: 'shared-1', size: 'thumb' }),
        React.createElement(CoverProbe, { bookId: 'shared-2', size: 'thumb' }),
        React.createElement(CoverProbe, { bookId: 'disabled-3', size: 'thumb', enabled: false }),
      ),
    );

    expect(observers).toHaveLength(1);
    expect(observers[0].observe).toHaveBeenCalledTimes(2);
    expect(api.fetchCover).not.toHaveBeenCalled();

    unmount();
    expect(observers[0].unobserve).toHaveBeenCalledTimes(2);
    expect(observers[0].disconnect).toHaveBeenCalledTimes(1);
  });

  it('disconnects observer and aborts in-flight fetch on unmount without leaking state', async () => {
    let capturedSignal: AbortSignal | undefined;
    let resolveFetch!: (blob: Blob | null) => void;

    vi.mocked(api.fetchCover).mockImplementation((_id, _size, signal) => {
      capturedSignal = signal;
      return new Promise<Blob | null>((resolve) => {
        resolveFetch = resolve;
      });
    });

    const { unmount } = render(React.createElement(CoverProbe, { bookId: 'book-unmount' }));

    act(() => {
      observers[0].trigger(true);
    });

    unmount();
    expect(observers[0].disconnect).toHaveBeenCalledTimes(1);
    expect(capturedSignal?.aborted).toBe(true);

    await act(async () => {
      resolveFetch(new Blob(['late-img']));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(createObjectURLSpy).not.toHaveBeenCalled();
    expect(getCoverCacheSizeForTests()).toBe(0);
  });

  it('evicts oldest covers beyond LRU cap and revokes all URLs on clearCoverUrlCache', async () => {
    vi.mocked(api.fetchCover).mockImplementation(async () => new Blob(['img']));

    // Cache 201 distinct books to exercise the MAX_CACHED_COVERS = 200 LRU eviction branch
    for (let i = 0; i < 201; i += 1) {
      const { unmount } = render(
        React.createElement(CoverProbe, { bookId: `lru-book-${i}`, size: 'thumb' }),
      );
      await act(async () => {
        observers[observers.length - 1].trigger(true);
        await Promise.resolve();
        await Promise.resolve();
      });
      unmount();
    }

    expect(getCoverCacheSizeForTests()).toBe(200);
    expect(revokeObjectURLSpy).toHaveBeenCalledWith('blob:cover-1');

    clearCoverUrlCache();
    expect(getCoverCacheSizeForTests()).toBe(0);
    expect(revokeObjectURLSpy.mock.calls.length).toBe(201);
  });

  it('fetches and updates cover reactively on a mounted card when enabled and coverVersion change', async () => {
    vi.mocked(api.fetchCover)
      .mockResolvedValueOnce(new Blob(['cover-v1']))
      .mockResolvedValueOnce(new Blob(['cover-v2']));

    const { rerender } = render(
      React.createElement(CoverProbe, {
        bookId: 'book-reactive',
        coverVersion: undefined,
        size: 'thumb',
        enabled: false,
      }),
    );

    expect(screen.getByTestId('cover-probe')).toHaveTextContent('empty');
    expect(observers).toHaveLength(0);
    expect(api.fetchCover).not.toHaveBeenCalled();

    // Background processing finishes: enabled becomes true and coverVersion arrives without remounting
    rerender(
      React.createElement(CoverProbe, {
        bookId: 'book-reactive',
        coverVersion: 'covers/v1-thumb.jpg',
        size: 'thumb',
        enabled: true,
      }),
    );

    expect(observers).toHaveLength(1);
    await act(async () => {
      observers[0].trigger(true);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId('cover-probe')).toHaveTextContent('blob:cover-1');
    expect(api.fetchCover).toHaveBeenCalledTimes(1);

    // Reparse / cover replacement updates coverVersion while staying mounted
    rerender(
      React.createElement(CoverProbe, {
        bookId: 'book-reactive',
        coverVersion: 'covers/v2-thumb.jpg',
        size: 'thumb',
        enabled: true,
      }),
    );

    await act(async () => {
      observers[observers.length - 1].trigger(true);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId('cover-probe')).toHaveTextContent('blob:cover-2');
    expect(revokeObjectURLSpy).toHaveBeenCalledWith('blob:cover-1');
    expect(api.fetchCover).toHaveBeenCalledTimes(2);
  });

  it('drops revoked blob URLs after clearCoverUrlCache on mounted cards and cleanly refetches', async () => {
    vi.mocked(api.fetchCover)
      .mockResolvedValueOnce(new Blob(['first']))
      .mockResolvedValueOnce(new Blob(['refetched']));

    const { unmount } = render(
      React.createElement(CoverProbe, { bookId: 'book-clear', size: 'thumb' }),
    );

    await act(async () => {
      observers[observers.length - 1].trigger(true);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId('cover-probe')).toHaveTextContent('blob:cover-1');

    act(() => {
      clearCoverUrlCache();
    });

    expect(revokeObjectURLSpy).toHaveBeenCalledWith('blob:cover-1');
    expect(screen.getByTestId('cover-probe')).toHaveTextContent('empty');

    await act(async () => {
      observers[observers.length - 1].trigger(true);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId('cover-probe')).toHaveTextContent('blob:cover-2');
    expect(api.fetchCover).toHaveBeenCalledTimes(2);

    unmount();
    clearCoverUrlCache();
    expect(revokeObjectURLSpy).toHaveBeenCalledWith('blob:cover-2');
    expect(getCoverCacheSizeForTests()).toBe(0);
  });

  it('keeps mounted covers alive during LRU eviction by evicting unmounted entries first', async () => {
    vi.mocked(api.fetchCover).mockImplementation(async () => new Blob(['img']));

    const mounted = render(
      React.createElement(CoverProbe, { bookId: 'mounted-book-0', size: 'thumb' }),
    );
    await act(async () => {
      observers[observers.length - 1].trigger(true);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mounted.getByTestId('cover-probe')).toHaveTextContent('blob:cover-1');

    for (let i = 1; i <= 200; i += 1) {
      const temp = render(
        React.createElement(CoverProbe, { bookId: `unmounted-book-${i}`, size: 'thumb' }),
      );
      await act(async () => {
        const observer = observers[observers.length - 1];
        const target = observer.elements[observer.elements.length - 1];
        observer.callback(
          [{ isIntersecting: true, target } as IntersectionObserverEntry],
          observer as unknown as IntersectionObserver,
        );
        await Promise.resolve();
        await Promise.resolve();
      });
      temp.unmount();
    }

    expect(getCoverCacheSizeForTests()).toBe(200);
    // Mounted cover should not have been revoked; oldest unmounted entry was evicted instead.
    expect(revokeObjectURLSpy).not.toHaveBeenCalledWith('blob:cover-1');
    expect(revokeObjectURLSpy).toHaveBeenCalledWith('blob:cover-2');
    expect(mounted.getByTestId('cover-probe')).toHaveTextContent('blob:cover-1');

    mounted.unmount();
    clearCoverUrlCache();
    expect(revokeObjectURLSpy).toHaveBeenCalledWith('blob:cover-1');
    expect(getCoverCacheSizeForTests()).toBe(0);
  });

  it('deduplicates concurrent consumers for the same cover key and keeps the shared fetch alive until all consumers leave', async () => {
    const requests: Array<{ signal?: AbortSignal; resolve: (blob: Blob | null) => void }> = [];
    vi.mocked(api.fetchCover).mockImplementation(
      (_id, _size, signal) => new Promise<Blob | null>((resolve) => {
        signal?.addEventListener('abort', () => resolve(null), { once: true });
        requests.push({ signal, resolve });
      }),
    );

    const first = render(React.createElement(CoverProbe, { bookId: 'shared', coverVersion: 'v1', size: 'thumb' }));
    const second = render(React.createElement(CoverProbe, { bookId: 'shared', coverVersion: 'v1', size: 'thumb' }));
    act(() => {
      const observer = observers[0];
      observer.callback(
        observer.elements.map((target) => ({ isIntersecting: true, target } as IntersectionObserverEntry)),
        observer as unknown as IntersectionObserver,
      );
    });
    expect(requests).toHaveLength(1);
    expect(requests[0].signal?.aborted).toBe(false);

    // Unmounting one consumer must not abort the shared request for the remaining consumer.
    first.unmount();
    expect(requests[0].signal?.aborted).toBe(false);

    await act(async () => {
      requests[0].resolve(new Blob(['a']));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(second.getByTestId('cover-probe')).toHaveTextContent('blob:cover-1');

    // Second concurrent coverVersion for same book/size replaces the old entry once resolved.
    const v2 = render(React.createElement(CoverProbe, { bookId: 'shared', coverVersion: 'v2', size: 'thumb' }));
    act(() => {
      const observer = observers[observers.length - 1];
      const latest = observer.elements[observer.elements.length - 1];
      observer.callback(
        [{ isIntersecting: true, target: latest } as IntersectionObserverEntry],
        observer as unknown as IntersectionObserver,
      );
    });
    expect(requests).toHaveLength(2);
    await act(async () => {
      requests[1].resolve(new Blob(['c']));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(v2.container.querySelector('[data-testid="cover-probe"]')).toHaveTextContent('blob:cover-2');

    // When every consumer of a deduplicated fetch unmounts mid-flight, the shared request aborts.
    const third = render(React.createElement(CoverProbe, { bookId: 'shared-abort', coverVersion: 'v1', size: 'thumb' }));
    const fourth = render(React.createElement(CoverProbe, { bookId: 'shared-abort', coverVersion: 'v1', size: 'thumb' }));
    act(() => {
      const observer = observers[observers.length - 1];
      const lastTwo = observer.elements.slice(-2);
      observer.callback(
        lastTwo.map((target) => ({ isIntersecting: true, target } as IntersectionObserverEntry)),
        observer as unknown as IntersectionObserver,
      );
    });
    expect(requests).toHaveLength(3);
    third.unmount();
    expect(requests[2].signal?.aborted).toBe(false);
    fourth.unmount();
    expect(requests[2].signal?.aborted).toBe(true);

    v2.unmount();
    second.unmount();
  });

  it('prioritizes in-viewport covers in visual order ahead of offscreen prefetch cards and adapts concurrency on slow links', async () => {
    const originalConnection = Object.getOwnPropertyDescriptor(navigator, 'connection');
    Object.defineProperty(navigator, 'connection', {
      configurable: true,
      value: { downlink: 0.75, saveData: false },
    });
    const originalInnerWidth = window.innerWidth;
    const originalInnerHeight = window.innerHeight;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });

    const started: string[] = [];
    const resolvers = new Map<string, (blob: Blob | null) => void>();
    vi.mocked(api.fetchCover).mockImplementation(
      (id, _size, signal) => new Promise<Blob | null>((resolve) => {
        signal?.addEventListener('abort', () => resolve(null), { once: true });
        started.push(id);
        resolvers.set(id, resolve);
      }),
    );

    try {
      render(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(CoverProbe, { bookId: 'offscreen-card', size: 'thumb' }),
          React.createElement(CoverProbe, { bookId: 'visible-row2', size: 'thumb' }),
          React.createElement(CoverProbe, { bookId: 'visible-row1-right', size: 'thumb' }),
          React.createElement(CoverProbe, { bookId: 'visible-row1-left', size: 'thumb' }),
        ),
      );

      const observer = observers[0];
      const [offscreenEl, row2El, row1RightEl, row1LeftEl] = observer.elements;
      const makeRect = (top: number, left: number): DOMRectReadOnly =>
        ({ top, left, bottom: top + 200, right: left + 160, width: 160, height: 200, x: left, y: top, toJSON: () => ({}) });

      act(() => {
        observer.callback(
          [
            { isIntersecting: true, target: offscreenEl, boundingClientRect: makeRect(900, 16) } as IntersectionObserverEntry,
            { isIntersecting: true, target: row2El, boundingClientRect: makeRect(500, 16) } as IntersectionObserverEntry,
            { isIntersecting: true, target: row1RightEl, boundingClientRect: makeRect(200, 200) } as IntersectionObserverEntry,
            { isIntersecting: true, target: row1LeftEl, boundingClientRect: makeRect(200, 16) } as IntersectionObserverEntry,
          ],
          observer as unknown as IntersectionObserver,
        );
      });

      // On a 0.75 Mbps link (concurrency = 2), only top-row visible cards start first, left-to-right.
      expect(started).toEqual(['visible-row1-left', 'visible-row1-right']);

      await act(async () => {
        resolvers.get('visible-row1-left')?.(new Blob(['img-1']));
        await Promise.resolve();
        await Promise.resolve();
      });

      // Next visible card starts; offscreen card still waits while visible cards remain active.
      expect(started).toEqual(['visible-row1-left', 'visible-row1-right', 'visible-row2']);

      await act(async () => {
        resolvers.get('visible-row1-right')?.(new Blob(['img-2']));
        await Promise.resolve();
        await Promise.resolve();
      });
      // visible-row2 is still active, so offscreen prefetch does not steal its bandwidth.
      expect(started).toEqual(['visible-row1-left', 'visible-row1-right', 'visible-row2']);

      await act(async () => {
        resolvers.get('visible-row2')?.(new Blob(['img-3']));
        await Promise.resolve();
        await Promise.resolve();
      });
      // Once all visible covers complete, offscreen prefetch starts immediately.
      expect(started).toEqual(['visible-row1-left', 'visible-row1-right', 'visible-row2', 'offscreen-card']);
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalInnerWidth });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: originalInnerHeight });
      if (originalConnection) {
        Object.defineProperty(navigator, 'connection', originalConnection);
      } else {
        delete (navigator as Navigator & { connection?: unknown }).connection;
      }
    }
  });

  it('aborts in-flight deduplicated fetches when clearCoverUrlCache runs', async () => {
    let capturedSignal: AbortSignal | undefined;
    vi.mocked(api.fetchCover).mockImplementation(
      (_id, _size, signal) => {
        capturedSignal = signal;
        return new Promise<Blob | null>((resolve) => {
          signal?.addEventListener('abort', () => resolve(null), { once: true });
        });
      },
    );

    render(React.createElement(CoverProbe, { bookId: 'book-clear-inflight', size: 'thumb' }));
    act(() => {
      observers[0].trigger(true);
    });
    expect(capturedSignal?.aborted).toBe(false);

    act(() => {
      clearCoverUrlCache();
    });
    expect(capturedSignal?.aborted).toBe(true);
  });

  it('promotes queued offscreen covers when scrolled into viewport or joined by a visible consumer, and adapts from measured throughput', async () => {
    const originalConnection = Object.getOwnPropertyDescriptor(navigator, 'connection');
    Object.defineProperty(navigator, 'connection', {
      configurable: true,
      value: { downlink: 2.5, saveData: false },
    });
    const originalInnerWidth = window.innerWidth;
    const originalInnerHeight = window.innerHeight;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 800 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 });

    let nowMs = 1_000;
    const perfSpy = vi.spyOn(performance, 'now').mockImplementation(() => nowMs);
    const started: string[] = [];
    const resolvers = new Map<string, (blob: Blob | null) => void>();
    vi.mocked(api.fetchCover).mockImplementation(
      (id, _size, signal) => new Promise<Blob | null>((resolve) => {
        signal?.addEventListener('abort', () => resolve(null), { once: true });
        started.push(id);
        resolvers.set(id, resolve);
      }),
    );

    try {
      render(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(CoverProbe, { bookId: 'vis-1', size: 'thumb' }),
          React.createElement(CoverProbe, { bookId: 'vis-2', size: 'thumb' }),
          React.createElement(CoverProbe, { bookId: 'vis-3', size: 'thumb' }),
          React.createElement(CoverProbe, { bookId: 'scroll-in', size: 'thumb' }),
          React.createElement(CoverProbe, { bookId: 'joined-later', size: 'thumb' }),
        ),
      );

      const observer = observers[0];
      const [v1, v2, v3, scrollInEl, joinedEl] = observer.elements;
      const makeRect = (top: number, left = 16): DOMRectReadOnly =>
        ({ top, left, bottom: top + 200, right: left + 160, width: 160, height: 200, x: left, y: top, toJSON: () => ({}) });

      let scrollInTop = 920;
      vi.spyOn(scrollInEl, 'getBoundingClientRect').mockImplementation(() => makeRect(scrollInTop));
      vi.spyOn(joinedEl, 'getBoundingClientRect').mockImplementation(() => makeRect(960));

      act(() => {
        observer.callback(
          [
            { isIntersecting: true, target: v1, boundingClientRect: makeRect(100, 16) } as IntersectionObserverEntry,
            { isIntersecting: true, target: v2, boundingClientRect: makeRect(100, 200) } as IntersectionObserverEntry,
            { isIntersecting: true, target: v3, boundingClientRect: makeRect(100, 400) } as IntersectionObserverEntry,
            { isIntersecting: true, target: scrollInEl, boundingClientRect: makeRect(920, 16) } as IntersectionObserverEntry,
            { isIntersecting: true, target: joinedEl, boundingClientRect: makeRect(960, 200) } as IntersectionObserverEntry,
          ],
          observer as unknown as IntersectionObserver,
        );
      });

      // Medium downlink (2.5 Mbps) runs 3 visible covers concurrently; offscreen covers stay queued.
      expect(started).toEqual(['vis-1', 'vis-2', 'vis-3']);

      // Scroll scrollInEl into the viewport and finish vis-1 slowly (10 KiB in 500ms -> ~0.48 Mbps total -> slows to 2 concurrent).
      scrollInTop = 300;
      nowMs = 1_500;
      await act(async () => {
        resolvers.get('vis-1')?.(new Blob([new Uint8Array(10 * 1024)]));
        await Promise.resolve();
        await Promise.resolve();
      });
      // Because measured throughput dropped concurrency to 2 and vis-2 + vis-3 are still active (2/2), nothing new starts yet.
      expect(started).toEqual(['vis-1', 'vis-2', 'vis-3']);

      // Finish vis-2 -> scroll-in is now promoted from prefetch to visible and starts immediately!
      nowMs = 1_650;
      await act(async () => {
        resolvers.get('vis-2')?.(new Blob([new Uint8Array(10 * 1024)]));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(started).toEqual(['vis-1', 'vis-2', 'vis-3', 'scroll-in']);

      // A second visible consumer for 'joined-later' promotes the existing queued flight without duplicating it.
      render(React.createElement(CoverProbe, { bookId: 'joined-later', size: 'thumb' }));
      const joinedVisibleEl = observer.elements[observer.elements.length - 1];
      act(() => {
        observer.callback(
          [{ isIntersecting: true, target: joinedVisibleEl, boundingClientRect: makeRect(250, 16) } as IntersectionObserverEntry],
          observer as unknown as IntersectionObserver,
        );
      });
      await act(async () => {
        resolvers.get('vis-3')?.(new Blob(['ok']));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(started).toEqual(['vis-1', 'vis-2', 'vis-3', 'scroll-in', 'joined-later']);

      // saveData forces slow concurrency = 2 immediately.
      Object.defineProperty(navigator, 'connection', {
        configurable: true,
        value: { downlink: 10, saveData: true },
      });
      await act(async () => {
        clearCoverUrlCache();
        await Promise.resolve();
        await Promise.resolve();
      });
      started.length = 0;
      render(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(CoverProbe, { bookId: 'sd-1', size: 'thumb' }),
          React.createElement(CoverProbe, { bookId: 'sd-2', size: 'thumb' }),
          React.createElement(CoverProbe, { bookId: 'sd-3', size: 'thumb' }),
        ),
      );
      const sdObs = observers[observers.length - 1];
      act(() => {
        sdObs.callback(
          sdObs.elements.slice(-3).map((target, idx) => ({
            isIntersecting: true,
            target,
            boundingClientRect: makeRect(100, idx * 180),
          } as IntersectionObserverEntry)),
          sdObs as unknown as IntersectionObserver,
        );
      });
      expect(started).toEqual(['sd-1', 'sd-2']);
    } finally {
      perfSpy.mockRestore();
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalInnerWidth });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: originalInnerHeight });
      if (originalConnection) {
        Object.defineProperty(navigator, 'connection', originalConnection);
      } else {
        delete (navigator as Navigator & { connection?: unknown }).connection;
      }
    }
  });

  it('skips observing when IntersectionObserver is unavailable and evicts missing covers past cap', async () => {
    const origIO = globalThis.IntersectionObserver;
    // @ts-expect-error testing missing browser API fallback
    globalThis.IntersectionObserver = undefined;
    const noIO = render(React.createElement(CoverProbe, { bookId: 'no-io', size: 'thumb' }));
    expect(noIO.getByTestId('cover-probe')).toHaveTextContent('empty');
    noIO.unmount();
    globalThis.IntersectionObserver = origIO;

    vi.mocked(api.fetchCover).mockResolvedValue(null);
    for (let i = 0; i < 502; i += 1) {
      const node = render(React.createElement(CoverProbe, { bookId: `miss-${i}`, size: 'thumb' }));
      await act(async () => {
        const observer = observers[observers.length - 1];
        const target = observer.elements[observer.elements.length - 1];
        observer.callback(
          [{ isIntersecting: true, target } as IntersectionObserverEntry],
          observer as unknown as IntersectionObserver,
        );
        await Promise.resolve();
        await Promise.resolve();
      });
      node.unmount();
    }
    expect(getCoverCacheSizeForTests()).toBe(0);
  });
});
