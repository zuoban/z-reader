import type { ComponentProps } from 'react';
import { useWindowVirtualizer } from '@tanstack/react-virtual';
import { act, render, screen, waitFor } from '@/test/render';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { VirtualBookGrid } from '@/components/VirtualBookGrid';

vi.mock('@tanstack/react-virtual', { spy: true });

type IoCallback = IntersectionObserverCallback;

let ioCallback: IoCallback | null = null;
let observedTargets: Element[] = [];
let roCallback: ResizeObserverCallback | null = null;
let originalResizeObserver: typeof ResizeObserver | undefined;

function fireIntersection(isIntersecting = true) {
  if (!ioCallback || observedTargets.length === 0) return;
  const entries = observedTargets.map((target) => ({
    isIntersecting,
    target,
    intersectionRatio: isIntersecting ? 1 : 0,
    time: Date.now(),
    boundingClientRect: target.getBoundingClientRect(),
    intersectionRect: target.getBoundingClientRect(),
    rootBounds: null,
  })) as IntersectionObserverEntry[];
  act(() => {
    ioCallback?.(entries, {} as IntersectionObserver);
  });
}

function installLayoutMocks(width = 800, height = 400) {
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get() {
      return width;
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get() {
      return height;
    },
  });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement
  ) {
    const isSentinel = this.getAttribute('aria-hidden') === 'true';
    // Place sentinel just below the fold so fill-viewport logic can treat it as near.
    if (isSentinel) {
      return {
        x: 0,
        y: 500,
        top: 500,
        left: 0,
        right: width,
        bottom: 501,
        width,
        height: 1,
        toJSON() {
          return {};
        },
      } as DOMRect;
    }
    return {
      x: 0,
      y: 80,
      top: 80,
      left: 0,
      right: width,
      bottom: 80 + height,
      width,
      height,
      toJSON() {
        return {};
      },
    } as DOMRect;
  });
}

type GridItem = { id: string; title: string };
type GridProps = ComponentProps<typeof VirtualBookGrid<GridItem>>;

function renderGrid(props: Partial<GridProps> = {}) {
  const {
    items = Array.from({ length: 12 }, (_, i) => ({
      id: `b-${i + 1}`,
      title: `Book ${i + 1}`,
    })),
    getItemKey = (item: GridItem) => item.id,
    renderItem = (item: GridItem) => <button type="button">{item.title}</button>,
    ...rest
  } = props;

  return render(
    <VirtualBookGrid
      items={items}
      getItemKey={getItemKey}
      renderItem={renderItem}
      {...rest}
    />
  );
}

describe('VirtualBookGrid', () => {
  beforeEach(() => {
    vi.mocked(useWindowVirtualizer).mockClear();
    ioCallback = null;
    observedTargets = [];
    roCallback = null;
    vi.useFakeTimers({ shouldAdvanceTime: true });

    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(cb: IoCallback) {
          ioCallback = cb;
        }
        observe(target: Element) {
          observedTargets.push(target);
        }
        unobserve(target: Element) {
          observedTargets = observedTargets.filter((t) => t !== target);
        }
        disconnect() {
          observedTargets = [];
        }
        takeRecords() {
          return [];
        }
      }
    );

    originalResizeObserver = globalThis.ResizeObserver;
    class ResizeObserverTestMock {
      constructor(cb: ResizeObserverCallback) {
        roCallback = cb;
      }
      observe() {
        // no-op; tests drive measure via layout mocks
        void roCallback;
      }
      unobserve() {}
      disconnect() {}
    }
    window.ResizeObserver = ResizeObserverTestMock as unknown as typeof ResizeObserver;
    globalThis.ResizeObserver = ResizeObserverTestMock as unknown as typeof ResizeObserver;

    vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    Object.defineProperty(window, 'scrollY', { configurable: true, value: 0, writable: true });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800, writable: true });
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 800, writable: true });

    installLayoutMocks(800, 420);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    if (originalResizeObserver) {
      window.ResizeObserver = originalResizeObserver;
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  it('keeps a focused list row mounted outside the viewport with 1,000 loaded books', async () => {
    installLayoutMocks(800, 89);
    const items = Array.from({ length: 1_000 }, (_, index) => ({
      id: `book-${index}`, title: `List book ${index}`,
    }));
    const { container } = renderGrid({ items, layout: 'list' });
    const list = container.querySelector('[data-shelf-grid="virtual-list"]')!;
    const first = await screen.findByRole('button', { name: 'List book 0' });
    expect(list).toHaveAttribute('data-row-count', '1000');
    expect(list.querySelectorAll('[data-index]').length).toBeLessThan(30);

    act(() => first.focus());
    act(() => {
      window.scrollY = 500 * 89;
      window.dispatchEvent(new Event('scroll'));
    });
    const middle = await screen.findByRole('button', { name: 'List book 500' });
    expect(first).toHaveFocus();
    expect(list.querySelectorAll('[data-index]').length).toBeLessThan(30);

    act(() => middle.focus());
    expect(first).not.toBeInTheDocument();
  });

  it('renders item content and exposes grid metadata', async () => {
    renderGrid();

    await waitFor(() => {
      expect(screen.getByText('Book 1')).toBeInTheDocument();
    });

    const root = document.querySelector('[data-shelf-grid="virtual"]');
    expect(root).toBeTruthy();
    expect(root?.getAttribute('data-column-count')).toBeTruthy();
    expect(Number(root?.getAttribute('data-row-count'))).toBeGreaterThan(0);
  });

  it('reuses row measurements when only card content changes', () => {
    const items = [{ id: 'book', title: 'Book' }];
    const grid = (label: string) => (
      <VirtualBookGrid
        items={items}
        getItemKey={(item) => item.id}
        renderItem={(item) => `${item.title} ${label}`}
      />
    );
    const { rerender } = render(grid('unselected'));
    expect(screen.getByText('Book unselected')).toBeInTheDocument();
    const virtualizer = vi.mocked(useWindowVirtualizer).mock.results.at(-1)?.value;
    const cachedMeasurements = virtualizer.measurementsCache;
    expect(cachedMeasurements).toHaveLength(1);

    rerender(grid('selected'));

    expect(screen.getByText('Book selected')).toBeInTheDocument();
    expect(virtualizer.measurementsCache).toBe(cachedMeasurements);
  });

  it('keeps stable list row DOM nodes on the first render when a new page is appended', () => {
    installLayoutMocks(800, 89);
    const page1 = Array.from({ length: 2 }, (_, i) => ({
      id: `book-${i + 1}`,
      title: `List book ${i + 1}`,
    }));
    const page2 = [
      ...page1,
      { id: 'book-3', title: 'List book 3' },
      { id: 'book-4', title: 'List book 4' },
    ];
    const renderList = (items: GridItem[], isLoadingMore: boolean) => (
      <VirtualBookGrid
        items={items}
        layout="list"
        isLoadingMore={isLoadingMore}
        getItemKey={(item) => item.id}
        renderItem={(item) => <button type="button">{item.title}</button>}
      />
    );

    const { container, rerender } = render(renderList(page1, true));
    expect(container.querySelector('[data-shelf-item="book-3"]')).toBeNull();

    // First render carrying page 2 must already key new rows by item id rather than index.
    rerender(renderList(page2, true));
    const mountedNode = container.querySelector('[data-shelf-item="book-3"]');
    expect(mountedNode).not.toBeNull();

    // Subsequent state update (e.g. isLoadingMore -> false) must not unmount/remount the row.
    rerender(renderList(page2, false));
    expect(container.querySelector('[data-shelf-item="book-3"]')).toBe(mountedNode);
    expect(mountedNode?.isConnected).toBe(true);
  });

  it('requests load more when the end sentinel is near the viewport', async () => {
    const onEndReached = vi.fn();
    renderGrid({
      onEndReached,
      canLoadMore: true,
      isLoadingMore: false,
      items: Array.from({ length: 6 }, (_, i) => ({ id: `b-${i}`, title: `Book ${i}` })),
    });

    await waitFor(() => {
      expect(onEndReached).toHaveBeenCalled();
    });
  });

  it('does not load more while a page is already in flight', async () => {
    const onEndReached = vi.fn();
    renderGrid({
      onEndReached,
      canLoadMore: true,
      isLoadingMore: true,
      items: Array.from({ length: 6 }, (_, i) => ({ id: `b-${i}`, title: `Book ${i}` })),
    });

    await act(async () => {
      fireIntersection(true);
      await vi.advanceTimersByTimeAsync(500);
    });

    expect(onEndReached).not.toHaveBeenCalled();
  });

  it('does not load more when canLoadMore is false', async () => {
    const onEndReached = vi.fn();
    renderGrid({
      onEndReached,
      canLoadMore: false,
      isLoadingMore: false,
      items: Array.from({ length: 6 }, (_, i) => ({ id: `b-${i}`, title: `Book ${i}` })),
    });

    await act(async () => {
      fireIntersection(true);
      await vi.advanceTimersByTimeAsync(500);
    });

    expect(onEndReached).not.toHaveBeenCalled();
  });

  it('throttles burst end-reached signals', async () => {
    const onEndReached = vi.fn();
    const { rerender } = render(
      <VirtualBookGrid
        items={Array.from({ length: 6 }, (_, i) => ({ id: `b-${i}`, title: `Book ${i}` }))}
        getItemKey={(item) => item.id}
        renderItem={(item) => <span>{item.title}</span>}
        onEndReached={onEndReached}
        canLoadMore
        isLoadingMore={false}
      />
    );

    await waitFor(() => {
      expect(onEndReached).toHaveBeenCalledTimes(1);
    });

    // Parent still "loading" then finishes without growing the list enough —
    // a rapid second intersection within the throttle window must not spam.
    rerender(
      <VirtualBookGrid
        items={Array.from({ length: 6 }, (_, i) => ({ id: `b-${i}`, title: `Book ${i}` }))}
        getItemKey={(item) => item.id}
        renderItem={(item) => <span>{item.title}</span>}
        onEndReached={onEndReached}
        canLoadMore
        isLoadingMore
      />
    );
    rerender(
      <VirtualBookGrid
        items={Array.from({ length: 6 }, (_, i) => ({ id: `b-${i}`, title: `Book ${i}` }))}
        getItemKey={(item) => item.id}
        renderItem={(item) => <span>{item.title}</span>}
        onEndReached={onEndReached}
        canLoadMore
        isLoadingMore={false}
      />
    );

    await act(async () => {
      fireIntersection(true);
      await vi.advanceTimersByTimeAsync(100);
      fireIntersection(true);
    });

    // Still only the original call until throttle elapses.
    expect(onEndReached).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
      fireIntersection(true);
    });

    expect(onEndReached).toHaveBeenCalledTimes(2);
  });

  it('scrolls to the first row when resetKey changes', async () => {
    const scrollToIndex = vi.fn();
    // useWindowVirtualizer is hard to spy; assert via window.scrollTo path when empty,
    // and via re-render with resetKey not crashing when rows exist.
    const { rerender } = render(
      <VirtualBookGrid
        items={Array.from({ length: 20 }, (_, i) => ({ id: `b-${i}`, title: `Book ${i}` }))}
        getItemKey={(item) => item.id}
        renderItem={(item) => <span>{item.title}</span>}
        resetKey="all"
        onEndReached={vi.fn()}
        canLoadMore={false}
      />
    );

    await waitFor(() => {
      expect(screen.getByText('Book 0')).toBeInTheDocument();
    });

    Object.defineProperty(window, 'scrollY', { configurable: true, value: 1200, writable: true });

    rerender(
      <VirtualBookGrid
        items={Array.from({ length: 4 }, (_, i) => ({ id: `f-${i}`, title: `Filtered ${i}` }))}
        getItemKey={(item) => item.id}
        renderItem={(item) => <span>{item.title}</span>}
        resetKey="category:古典"
        onEndReached={vi.fn()}
        canLoadMore={false}
      />
    );

    await waitFor(() => {
      expect(screen.getByText('Filtered 0')).toBeInTheDocument();
    });

    // reset path exercised without throwing; scroll helpers may be used by virtualizer.
    expect(window.scrollTo).toHaveBeenCalled();
    void scrollToIndex;
  });

  it('does not scroll down past the shelf controls when resetKey changes near the top', async () => {
    const { rerender } = render(
      <VirtualBookGrid
        items={Array.from({ length: 20 }, (_, i) => ({ id: `b-${i}`, title: `Book ${i}` }))}
        getItemKey={(item) => item.id}
        renderItem={(item) => <span>{item.title}</span>}
        resetKey="all"
        onEndReached={vi.fn()}
        canLoadMore={false}
      />
    );

    await waitFor(() => {
      expect(screen.getByText('Book 0')).toBeInTheDocument();
    });

    vi.mocked(window.scrollTo).mockClear();
    Object.defineProperty(window, 'scrollY', { configurable: true, value: 0, writable: true });

    rerender(
      <VirtualBookGrid
        items={Array.from({ length: 20 }, (_, i) => ({ id: `s-${i}`, title: `Matched ${i}` }))}
        getItemKey={(item) => item.id}
        renderItem={(item) => <span>{item.title}</span>}
        resetKey="q:测试图书"
        onEndReached={vi.fn()}
        canLoadMore={false}
      />
    );

    await waitFor(() => {
      expect(screen.getByText('Matched 0')).toBeInTheDocument();
    });

    expect(window.scrollTo).not.toHaveBeenCalled();
  });

  it('schedules a trailing retry when a fast page finishes inside the throttle window', async () => {
    const onEndReached = vi.fn();
    const { rerender } = render(
      <VirtualBookGrid
        items={Array.from({ length: 6 }, (_, i) => ({ id: `b-${i}`, title: `Book ${i}` }))}
        getItemKey={(item) => item.id}
        renderItem={(item) => <span>{item.title}</span>}
        onEndReached={onEndReached}
        canLoadMore
        isLoadingMore={false}
      />
    );

    await waitFor(() => {
      expect(onEndReached).toHaveBeenCalledTimes(1);
    });

    // Simulate a fast page completing within 100ms while sentinel remains visible.
    rerender(
      <VirtualBookGrid
        items={Array.from({ length: 6 }, (_, i) => ({ id: `b-${i}`, title: `Book ${i}` }))}
        getItemKey={(item) => item.id}
        renderItem={(item) => <span>{item.title}</span>}
        onEndReached={onEndReached}
        canLoadMore
        isLoadingMore
      />
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    rerender(
      <VirtualBookGrid
        items={Array.from({ length: 12 }, (_, i) => ({ id: `b-${i}`, title: `Book ${i}` }))}
        getItemKey={(item) => item.id}
        renderItem={(item) => <span>{item.title}</span>}
        onEndReached={onEndReached}
        canLoadMore
        isLoadingMore={false}
      />
    );

    // Throttled immediately after fast page load, but must fire automatically once throttle expires
    // without requiring a new IntersectionObserver event.
    expect(onEndReached).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(350);
    });

    expect(onEndReached).toHaveBeenCalledTimes(2);
  });

  it('cancels a pending trailing retry timer when canLoadMore becomes false or on unmount', async () => {
    const onEndReached = vi.fn();
    const { rerender, unmount } = render(
      <VirtualBookGrid
        items={Array.from({ length: 6 }, (_, i) => ({ id: `b-${i}`, title: `Book ${i}` }))}
        getItemKey={(item) => item.id}
        renderItem={(item) => <span>{item.title}</span>}
        onEndReached={onEndReached}
        canLoadMore
        isLoadingMore={false}
      />
    );

    await waitFor(() => {
      expect(onEndReached).toHaveBeenCalledTimes(1);
    });

    // Queue a trailing retry inside the throttle window.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
      fireIntersection(true);
    });
    expect(onEndReached).toHaveBeenCalledTimes(1);

    // Disable further loads before the timer fires.
    rerender(
      <VirtualBookGrid
        items={Array.from({ length: 6 }, (_, i) => ({ id: `b-${i}`, title: `Book ${i}` }))}
        getItemKey={(item) => item.id}
        renderItem={(item) => <span>{item.title}</span>}
        onEndReached={onEndReached}
        canLoadMore={false}
        isLoadingMore={false}
      />
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(onEndReached).toHaveBeenCalledTimes(1);

    // Re-enable, trigger, queue another retry, and unmount before timer elapses.
    rerender(
      <VirtualBookGrid
        items={Array.from({ length: 6 }, (_, i) => ({ id: `b-${i}`, title: `Book ${i}` }))}
        getItemKey={(item) => item.id}
        renderItem={(item) => <span>{item.title}</span>}
        onEndReached={onEndReached}
        canLoadMore
        isLoadingMore={false}
      />
    );
    await waitFor(() => {
      expect(onEndReached).toHaveBeenCalledTimes(2);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
      fireIntersection(true);
    });
    unmount();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(onEndReached).toHaveBeenCalledTimes(2);
  });

  it('releases loadLockRef when onEndReached returns early without toggling isLoadingMore', async () => {
    const onEndReached = vi.fn();
    render(
      <VirtualBookGrid
        items={Array.from({ length: 6 }, (_, i) => ({ id: `b-${i}`, title: `Book ${i}` }))}
        getItemKey={(item) => item.id}
        renderItem={(item) => <span>{item.title}</span>}
        onEndReached={onEndReached}
        canLoadMore
        isLoadingMore={false}
      />
    );

    await waitFor(() => {
      expect(onEndReached).toHaveBeenCalledTimes(1);
    });

    // Even though isLoadingMore never flipped to true, subsequent intersections after the
    // throttle window must not be permanently blocked by loadLockRef.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(450);
      fireIntersection(true);
    });

    expect(onEndReached).toHaveBeenCalledTimes(2);
  });

  it('keeps loadLockRef held while a Promise-returning onEndReached is pending and releases on settle', async () => {
    let resolveFirst!: () => void;
    const onEndReached = vi
      .fn<() => Promise<void>>()
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveFirst = resolve;
          })
      )
      .mockResolvedValue(undefined);

    render(
      <VirtualBookGrid
        items={Array.from({ length: 6 }, (_, i) => ({ id: `b-${i}`, title: `Book ${i}` }))}
        getItemKey={(item) => item.id}
        renderItem={(item) => <span>{item.title}</span>}
        onEndReached={onEndReached}
        canLoadMore
        isLoadingMore={false}
      />
    );

    await waitFor(() => {
      expect(onEndReached).toHaveBeenCalledTimes(1);
    });

    // While the first Promise is still pending, intersections past 400ms must not re-fire.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
      fireIntersection(true);
    });
    expect(onEndReached).toHaveBeenCalledTimes(1);

    // Once the Promise resolves without ever flipping isLoadingMore, lock is released.
    await act(async () => {
      resolveFirst();
      await Promise.resolve();
    });
    await act(async () => {
      fireIntersection(true);
    });
    expect(onEndReached).toHaveBeenCalledTimes(2);
  });

  it('mounts the restored neighbourhood instead of row 0 during deep anchor restoration', async () => {
    installLayoutMocks(800, 89);
    const scrollBySpy = vi.spyOn(window, 'scrollBy').mockImplementation(() => {});
    const onRestored = vi.fn();
    const items = Array.from({ length: 1_000 }, (_, index) => ({
      id: `book-${index}`,
      title: `List book ${index}`,
    }));

    const { container } = renderGrid({
      items,
      layout: 'list',
      anchor: { id: 'book-500', index: 500, top: 240, end: 510 },
      onRestored,
    });

    expect(container.querySelector('[data-shelf-item="book-500"]')).toBeInTheDocument();
    expect(container.querySelector('[data-shelf-item="book-0"]')).not.toBeInTheDocument();
    expect(scrollBySpy).toHaveBeenCalled();

    await waitFor(() => {
      expect(onRestored).toHaveBeenCalledTimes(1);
    });
  });
});
