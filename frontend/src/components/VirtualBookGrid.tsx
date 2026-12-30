import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { defaultRangeExtractor, useWindowVirtualizer, type Range } from '@tanstack/react-virtual';
import {
  estimateShelfRowHeight,
  getShelfColumnCount,
  getShelfGapPx,
  getShelfRowCount,
} from '@/lib/shelf-grid';
import { cn } from '@/lib/utils';
import type { ShelfAnchor } from '@/lib/shelf-position';

const LOAD_MORE_THROTTLE_MS = 400;
const LIST_ROW_HEIGHT = 89;

export interface VirtualBookGridProps<T> {
  items: T[];
  getItemKey: (item: T, index: number) => string;
  renderItem: (item: T, index: number) => ReactNode;
  /**
   * When this value changes (filter / sort / search), scroll to the list top
   * and allow another infinite-load cycle.
   */
  resetKey?: string | number;
  anchor?: ShelfAnchor | null;
  onVisibleItems?: (start: number, end: number) => void;
  onRestored?: () => void;
  /** Fired near the end for infinite load. Caller should no-op if busy. */
  onEndReached?: () => void | Promise<unknown>;
  /** Guard so the grid does not spam load-more while a page is in flight. */
  canLoadMore?: boolean;
  isLoadingMore?: boolean;
  /** How many rows before the last to start loading. */
  endReachedOffsetRows?: number;
  className?: string;
  listClassName?: string;
  overscan?: number;
  layout?: 'grid' | 'list';
}

export function VirtualBookGrid<T>({
  items,
  getItemKey,
  renderItem,
  resetKey,
  anchor,
  onVisibleItems,
  onRestored,
  onEndReached,
  canLoadMore = true,
  isLoadingMore = false,
  endReachedOffsetRows = 3,
  className,
  listClassName,
  overscan = 2,
  layout = 'grid',
}: VirtualBookGridProps<T>) {
  const listRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  // Start at 0 so SSR and hydration match; layout effect fills real width.
  const [width, setWidth] = useState(0);
  const [scrollMargin, setScrollMargin] = useState(0);
  const [focusedRowKey, setFocusedRowKey] = useState<string | null>(null);
  const isList = layout === 'list';

  // Stable refs for observer callbacks (avoid re-subscribe thrash).
  const onEndReachedRef = useRef(onEndReached);
  const canLoadMoreRef = useRef(canLoadMore);
  const isLoadingMoreRef = useRef(isLoadingMore);
  const loadLockRef = useRef(false);
  const loadTokenRef = useRef(0);
  const lastLoadAtRef = useRef(0);
  const trailingRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isSentinelIntersectingRef = useRef(false);
  const measureRafRef = useRef(0);
  const previousResetKeyRef = useRef(resetKey);

  const clearTrailingRetryTimer = useCallback(() => {
    if (trailingRetryTimerRef.current !== null) {
      clearTimeout(trailingRetryTimerRef.current);
      trailingRetryTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    onEndReachedRef.current = onEndReached;
    canLoadMoreRef.current = canLoadMore;
    isLoadingMoreRef.current = isLoadingMore;
  });

  // Clear in-flight lock when parent finishes loading.
  useEffect(() => {
    if (!isLoadingMore) {
      loadLockRef.current = false;
    }
  }, [isLoadingMore]);

  // Cancel pending retry timer when loading is disabled or component unmounts.
  useEffect(() => {
    if (!canLoadMore || !onEndReached) {
      clearTrailingRetryTimer();
    }
  }, [canLoadMore, clearTrailingRetryTimer, onEndReached]);

  useEffect(() => clearTrailingRetryTimer, [clearTrailingRetryTimer]);

  const columnCount = isList ? 1 : getShelfColumnCount(width || 360);
  const gap = isList ? 0 : getShelfGapPx(width || 360);
  const rowCount = useMemo(
    () => getShelfRowCount(items.length, columnCount),
    [items.length, columnCount]
  );
  const estimatedRowHeight = useMemo(
    () => isList ? LIST_ROW_HEIGHT : estimateShelfRowHeight(width || 360, columnCount),
    [width, columnCount, isList]
  );

  const applyChromeMeasure = useCallback(() => {
    const node = listRef.current;
    if (!node) return;
    const nextWidth = node.clientWidth;
    const nextMargin = node.getBoundingClientRect().top + window.scrollY;
    setWidth((prev) => (prev === nextWidth ? prev : nextWidth));
    setScrollMargin((prev) => (Math.abs(prev - nextMargin) < 0.5 ? prev : nextMargin));
  }, []);

  // Coalesce ResizeObserver / layout thrash into one paint frame.
  const measureChrome = useCallback(() => {
    if (typeof window === 'undefined') return;
    if (measureRafRef.current) return;
    measureRafRef.current = window.requestAnimationFrame(() => {
      measureRafRef.current = 0;
      applyChromeMeasure();
    });
  }, [applyChromeMeasure]);

  useLayoutEffect(() => {
    // First paint / item count change: measure immediately for correct scrollMargin.
    applyChromeMeasure();
  }, [applyChromeMeasure, items.length, resetKey]);

  useEffect(() => {
    const node = listRef.current;
    if (!node) return;

    const ro = new ResizeObserver(() => {
      measureChrome();
    });
    ro.observe(node);
    if (node.parentElement) ro.observe(node.parentElement);
    window.addEventListener('resize', measureChrome, { passive: true });
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', measureChrome);
      if (measureRafRef.current) {
        window.cancelAnimationFrame(measureRafRef.current);
        measureRafRef.current = 0;
      }
    };
  }, [measureChrome]);

  const estimateSize = useCallback(() => estimatedRowHeight, [estimatedRowHeight]);
  // The virtualizer uses the key function's identity to cache row measurements.
  const getGridRowKey = useCallback(
    (rowIndex: number) => `${columnCount}:${gap}:${rowIndex}`,
    [columnCount, gap]
  );
  const getListRowKey = useCallback(
    (rowIndex: number) => {
      const item = items[rowIndex];
      return item !== undefined ? getItemKey(item, rowIndex) : rowIndex;
    },
    [getItemKey, items]
  );

  const focusedRow = useMemo(() => focusedRowKey === null
    ? -1
    : items.findIndex((item, index) => getItemKey(item, index) === focusedRowKey),
  [focusedRowKey, getItemKey, items]);
  const foundIndex = useMemo(() => anchor
    ? items.findIndex((item, index) => getItemKey(item, index) === anchor.id) : -1,
  [anchor, getItemKey, items]);
  // Fetch only through the former viewport. A removed book must not trigger a full-library scan.
  const needsPage = Boolean(anchor && canLoadMore && items.length < Math.min(
    anchor.end, foundIndex < 0 ? anchor.end : foundIndex + anchor.end - anchor.index,
  ));
  const restoreIndex = !anchor || needsPage ? -1
    : foundIndex >= 0 ? foundIndex : Math.min(anchor.index, items.length - 1);
  const restoreRow = Math.floor(restoreIndex / columnCount);

  useEffect(() => {
    if (needsPage && !isLoadingMore) void onEndReached?.();
  }, [needsPage, isLoadingMore, onEndReached]);

  const rangeExtractor = useCallback((range: Range) => {
    if (restoreRow >= 0 && rowCount > 0) {
      // Mount the restored neighbourhood instead of row 0 while deep-return alignment
      // is pending, avoiding a top-of-shelf flash and wasted cover fetches.
      const viewportRows = typeof window !== 'undefined' && estimatedRowHeight > 0
        ? Math.ceil(window.innerHeight / estimatedRowHeight)
        : 4;
      const startRow = Math.max(0, restoreRow - viewportRows - overscan);
      const endRow = Math.min(rowCount - 1, restoreRow + viewportRows + overscan);
      const indexes: number[] = [];
      for (let i = startRow; i <= endRow; i += 1) indexes.push(i);
      if (focusedRow >= 0 && !indexes.includes(focusedRow)) {
        indexes.push(focusedRow);
        indexes.sort((a, b) => a - b);
      }
      return indexes;
    }
    const visible = defaultRangeExtractor(range);
    if (focusedRow >= 0 && !visible.includes(focusedRow)) visible.push(focusedRow);
    return focusedRow >= 0 ? visible.sort((a, b) => a - b) : visible;
  }, [estimatedRowHeight, focusedRow, overscan, restoreRow, rowCount]);

  const virtualizer = useWindowVirtualizer({
    count: rowCount,
    estimateSize,
    overscan,
    scrollMargin,
    getItemKey: isList ? getListRowKey : getGridRowKey,
    rangeExtractor,
  });

  // Remeasure cached sizes when layout breakpoints change.
  useEffect(() => {
    virtualizer.measure();
    // virtualizer identity is stable enough; key off layout inputs.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- measure only on layout change
  }, [columnCount, gap, estimatedRowHeight]);

  // Filter / sort / search: jump back so users see the new list from the top.
  useLayoutEffect(() => {
    // Initial mounting must leave the shelf heading and filter controls in view.
    if (previousResetKeyRef.current === resetKey) return;
    previousResetKeyRef.current = resetKey;
    if (resetKey === undefined) return;
    clearTrailingRetryTimer();
    loadTokenRef.current += 1;
    loadLockRef.current = false;
    lastLoadAtRef.current = 0;
    const node = listRef.current;
    const measuredTop = node ? node.getBoundingClientRect().top + window.scrollY : scrollMargin;
    const listTop = scrollMargin > 0 ? Math.min(scrollMargin, measuredTop) : measuredTop;
    // Only scroll back up when already scrolled past the list top; never push the
    // shelf heading, filter bar, or an open sort menu out of view.
    if (window.scrollY <= listTop + 40) return;
    if (rowCount > 0) {
      // Aligns window scroll with first row (accounts for scrollMargin).
      virtualizer.scrollToIndex(0, { align: 'start', behavior: 'auto' });
      return;
    }
    window.scrollTo({ top: Math.max(0, listTop - 12), behavior: 'auto' });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only on resetKey
  }, [resetKey]);

  /** True when the end probe is still within the prefetch window. */
  const isSentinelNearViewport = useCallback(() => {
    const sentinel = sentinelRef.current;
    if (!sentinel) return false;
    const prefetchPx = Math.round(estimatedRowHeight * endReachedOffsetRows);
    const rect = sentinel.getBoundingClientRect();
    return rect.top <= window.innerHeight + prefetchPx;
  }, [endReachedOffsetRows, estimatedRowHeight]);

  const isSentinelNearViewportRef = useRef(isSentinelNearViewport);
  useEffect(() => {
    isSentinelNearViewportRef.current = isSentinelNearViewport;
  }, [isSentinelNearViewport]);

  const requestLoadMore = useCallback(function attemptLoadMore() {
    if (!onEndReachedRef.current) return;
    if (!canLoadMoreRef.current || isLoadingMoreRef.current) return;
    if (loadLockRef.current) return;

    const now = Date.now();
    const elapsed = now - lastLoadAtRef.current;
    // Throttle bursts while scroll inertia fires many intersections, but schedule
    // a trailing retry so fast short pages or stalled sentinels never get dropped.
    if (elapsed < LOAD_MORE_THROTTLE_MS) {
      if (trailingRetryTimerRef.current === null) {
        trailingRetryTimerRef.current = setTimeout(() => {
          trailingRetryTimerRef.current = null;
          if (!canLoadMoreRef.current || isLoadingMoreRef.current) return;
          if (!isSentinelIntersectingRef.current && !isSentinelNearViewportRef.current()) {
            return;
          }
          attemptLoadMore();
        }, LOAD_MORE_THROTTLE_MS - elapsed);
      }
      return;
    }

    clearTrailingRetryTimer();
    const token = ++loadTokenRef.current;
    loadLockRef.current = true;
    lastLoadAtRef.current = now;

    const releaseLockIfIdle = () => {
      if (loadTokenRef.current === token && !isLoadingMoreRef.current) {
        loadLockRef.current = false;
      }
    };

    let result: void | Promise<unknown>;
    try {
      result = onEndReachedRef.current();
    } catch (error) {
      releaseLockIfIdle();
      throw error;
    }

    if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
      void Promise.resolve(result).then(releaseLockIfIdle, releaseLockIfIdle);
    } else {
      queueMicrotask(releaseLockIfIdle);
    }
  }, [clearTrailingRetryTimer]);

  // Sentinel at the bottom of the virtual list — more reliable than row-index checks.
  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!sentinel || !onEndReached || typeof IntersectionObserver === 'undefined') {
      isSentinelIntersectingRef.current = false;
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        const intersecting = entries.some((entry) => entry.isIntersecting);
        isSentinelIntersectingRef.current = intersecting;
        if (intersecting) {
          requestLoadMore();
        }
      },
      {
        root: null,
        // Start loading a couple of viewports early.
        rootMargin: `0px 0px ${Math.round(estimatedRowHeight * endReachedOffsetRows)}px 0px`,
        threshold: 0,
      }
    );

    observer.observe(sentinel);
    return () => {
      isSentinelIntersectingRef.current = false;
      observer.disconnect();
    };
  }, [endReachedOffsetRows, estimatedRowHeight, onEndReached, requestLoadMore]);

  // Short first pages / fast networks: if the sentinel is still on-screen after a
  // page arrives, keep loading until the viewport is filled or pages run out.
  useEffect(() => {
    if (!onEndReached) return;
    if (!canLoadMore || isLoadingMore) return;
    if (rowCount === 0) return;
    if (!isSentinelNearViewport()) return;
    requestLoadMore();
  }, [
    canLoadMore,
    isLoadingMore,
    isSentinelNearViewport,
    items.length,
    onEndReached,
    requestLoadMore,
    rowCount,
  ]);

  const virtualRows = virtualizer.getVirtualItems();
  const start = virtualizer.range?.startIndex;
  const end = virtualizer.range?.endIndex;
  useEffect(() => {
    if (!anchor && start !== undefined && end !== undefined) {
      onVisibleItems?.(start * columnCount, Math.min(items.length, (end + 1) * columnCount));
    }
  }, [anchor, columnCount, start, end, items.length, onVisibleItems]);
  const anchorMounted = restoreRow >= 0 && virtualRows.some(row => row.index === restoreRow);
  useLayoutEffect(() => {
    if (!anchor || !width || !anchorMounted || !onRestored) return;
    const align = () => {
      const item = listRef.current?.querySelector<HTMLElement>(`[data-shelf-index="${restoreIndex}"]`);
      if (!item) return;
      const rect = item.getBoundingClientRect();
      const top = Math.max(1 - rect.height, Math.min(anchor.top, window.innerHeight - 1));
      window.scrollBy({ top: rect.top - top, behavior: 'instant' });
    };
    align();
    let frame = requestAnimationFrame(() => {
      align();
      // Scrolling mounts and measures the neighbouring rows. Correct their estimate once.
      frame = requestAnimationFrame(() => {
        align();
        onRestored();
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [anchor, anchorMounted, onRestored, restoreIndex, width]);

  return (
    <div
      ref={listRef}
      data-shelf-grid={isList ? 'virtual-list' : 'virtual'}
      data-row-count={rowCount}
      data-column-count={columnCount}
      className={cn('relative w-full', className)}
    >
      <div
        className={cn('relative w-full', listClassName)}
        onBlur={isList ? (event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
            setFocusedRowKey(null);
          }
        } : undefined}
        style={{
          height: Math.max(virtualizer.getTotalSize(), 0),
          // Hint the browser about the reserved list box for fewer layout thrash frames.
          contain: 'layout style',
        }}
      >
        {virtualRows.map((virtualRow) => {
          const startIndex = virtualRow.index * columnCount;
          const rowItems = items.slice(startIndex, startIndex + columnCount);

          return (
            <div
              key={virtualRow.key}
              data-index={virtualRow.index}
              data-shelf-ledger-divider={(isList && virtualRow.index < rowCount - 1) || undefined}
              onFocus={isList ? () => setFocusedRowKey(String(getListRowKey(virtualRow.index))) : undefined}
              ref={isList ? virtualizer.measureElement : undefined}
              className="absolute left-0 top-0 w-full"
              style={{
                transform: `translate3d(0, ${virtualRow.start - scrollMargin}px, 0)`,
              }}
            >
              <div
                className="grid"
                style={{
                  gridTemplateColumns: `repeat(${columnCount}, minmax(0, 1fr))`,
                  gap: `${gap}px`,
                  paddingBottom: `${gap}px`,
                }}
              >
                {rowItems.map((item, colIndex) => {
                  const index = startIndex + colIndex;
                  const key = getItemKey(item, index);
                  return (
                    <div key={key} data-shelf-item={key} data-shelf-index={index} className="min-w-0">
                      {renderItem(item, index)}
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>

      {/* Load-more probe sits after the virtual space so it tracks true list end. */}
      <div
        ref={sentinelRef}
        aria-hidden="true"
        className="pointer-events-none h-px w-full"
      />
    </div>
  );
}
