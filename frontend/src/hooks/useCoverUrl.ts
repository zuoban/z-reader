import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import { api } from '@/lib/api';
import {
  getAccessGeneration,
  registerAuthCacheReset,
  subscribeAccessGeneration,
} from '@/lib/library-access';

// Global cover fetch queue with concurrency limit to avoid flooding
// the browser with parallel HTTP requests (browser limit ~6 per domain).
const MAX_CONCURRENT = 6;
const SLOW_LINK_CONCURRENT = 2;
const MEDIUM_LINK_CONCURRENT = 3;
const SLOW_LINK_MBPS = 1.2;
const MEDIUM_LINK_MBPS = 3.5;
const MIN_THROUGHPUT_SAMPLE_BYTES = 4 * 1024;
const MIN_THROUGHPUT_SAMPLE_MS = 10;
const MAX_CACHED_COVERS = 200;
const MAX_CACHED_MISSING_COVERS = 500;
/** Start loading slightly before cards enter the viewport. */
const COVER_ROOT_MARGIN = '240px 0px';

export interface CoverFetchScheduleOptions {
  prefetch?: boolean;
  order?: number;
  element?: Element;
}

type CoverJob = {
  run: () => void;
  cancelled: boolean;
  prefetch: boolean;
  order: number;
  seq: number;
  element?: Element;
};

type NetworkInformationLike = {
  downlink?: number;
  saveData?: boolean;
};

const pendingQueue: CoverJob[] = [];
let activeCount = 0;
let activeVisibleCount = 0;
let nextJobSeq = 0;
let batchingQueue = false;
let observedLinkBytesPerSec: number | null = null;

function isElementInViewport(element?: Element, rect?: DOMRectReadOnly): boolean {
  if (typeof window === 'undefined') return true;
  const box = rect ?? element?.getBoundingClientRect?.();
  if (!box || (box.width === 0 && box.height === 0 && box.top === 0 && box.bottom === 0)) {
    // Headless / jsdom mocks without layout geometry treat intersecting cards as visible.
    return true;
  }
  const viewportWidth = window.innerWidth || document.documentElement?.clientWidth || 0;
  const viewportHeight = window.innerHeight || document.documentElement?.clientHeight || 0;
  if (viewportWidth <= 0 || viewportHeight <= 0) return true;
  return box.bottom > 0 && box.top < viewportHeight && box.right > 0 && box.left < viewportWidth;
}

function visualOrder(rect?: DOMRectReadOnly): number {
  if (!rect || (rect.width === 0 && rect.height === 0 && rect.top === 0 && rect.bottom === 0)) {
    return 0;
  }
  // Bucket top by 16px so cards on the same shelf row sort cleanly left-to-right.
  const rowBucket = Math.round(rect.top / 16);
  return rowBucket * 10_000 + Math.round(rect.left);
}

function getEffectiveConcurrency(): number {
  const conn = typeof navigator !== 'undefined'
    ? (navigator as Navigator & { connection?: NetworkInformationLike }).connection
    : undefined;
  if (conn?.saveData) return SLOW_LINK_CONCURRENT;
  const observedMbps = observedLinkBytesPerSec !== null
    ? (observedLinkBytesPerSec * 8) / 1_000_000
    : null;
  const hintMbps =
    typeof conn?.downlink === 'number' && Number.isFinite(conn.downlink) && conn.downlink > 0
      ? conn.downlink
      : null;
  const mbps = observedMbps ?? hintMbps;
  if (mbps !== null) {
    if (mbps <= SLOW_LINK_MBPS) return SLOW_LINK_CONCURRENT;
    if (mbps <= MEDIUM_LINK_MBPS) return MEDIUM_LINK_CONCURRENT;
  }
  return MAX_CONCURRENT;
}

function recordCoverThroughput(bytes: number, elapsedMs: number, concurrentJobs: number) {
  if (bytes < MIN_THROUGHPUT_SAMPLE_BYTES) return;
  const clampedMs = Math.max(elapsedMs, MIN_THROUGHPUT_SAMPLE_MS);
  const estimatedLinkBps = ((bytes * 1000) / clampedMs) * Math.max(1, concurrentJobs);
  observedLinkBytesPerSec = observedLinkBytesPerSec === null
    ? estimatedLinkBps
    : observedLinkBytesPerSec * 0.55 + estimatedLinkBps * 0.45;
}

function promoteVisiblePrefetchJobs() {
  for (const job of pendingQueue) {
    if (job.cancelled || !job.prefetch || !job.element) continue;
    const rect = job.element.getBoundingClientRect?.();
    if (!rect || (rect.width === 0 && rect.height === 0)) continue;
    if (isElementInViewport(job.element, rect)) {
      job.prefetch = false;
      job.order = visualOrder(rect);
    }
  }
}

function pickNextJobIndex(allowPrefetch: boolean): number {
  let bestVisibleIdx = -1;
  let bestPrefetchIdx = -1;
  for (let i = 0; i < pendingQueue.length; i += 1) {
    const job = pendingQueue[i];
    if (job.cancelled) continue;
    if (!job.prefetch) {
      if (
        bestVisibleIdx < 0
        || job.order < pendingQueue[bestVisibleIdx].order
        || (job.order === pendingQueue[bestVisibleIdx].order && job.seq < pendingQueue[bestVisibleIdx].seq)
      ) {
        bestVisibleIdx = i;
      }
    } else if (allowPrefetch && bestPrefetchIdx < 0) {
      bestPrefetchIdx = i;
    }
  }
  if (bestVisibleIdx >= 0) return bestVisibleIdx;
  return allowPrefetch ? bestPrefetchIdx : -1;
}

function scheduleCoverJob(
  fetchFn: (signal: AbortSignal) => Promise<void>,
  options: CoverFetchScheduleOptions = {},
): {
  cancel: () => void;
  promote: (order: number, element?: Element) => void;
} {
  const controller = new AbortController();
  const job: CoverJob = {
    cancelled: false,
    prefetch: Boolean(options.prefetch),
    order: options.order ?? 0,
    seq: ++nextJobSeq,
    element: options.element,
    run: () => {
      if (job.cancelled) return;
      const countedVisible = !job.prefetch;
      activeCount += 1;
      if (countedVisible) activeVisibleCount += 1;
      void (async () => {
        try {
          await fetchFn(controller.signal);
        } catch {
          // ignore fetch/abort errors
        } finally {
          activeCount -= 1;
          if (countedVisible) activeVisibleCount -= 1;
          processQueue();
        }
      })();
    },
  };

  pendingQueue.push(job);
  if (!batchingQueue) processQueue();

  return {
    cancel: () => {
      job.cancelled = true;
      controller.abort();
      const index = pendingQueue.indexOf(job);
      if (index >= 0) pendingQueue.splice(index, 1);
    },
    promote: (order: number, element?: Element) => {
      if (job.cancelled) return;
      if (element) job.element = element;
      if (job.prefetch || order < job.order) {
        job.prefetch = false;
        job.order = order;
        if (!batchingQueue) processQueue();
      }
    },
  };
}

/**
 * Schedule a cover download. Returns a cancel function that aborts both the
 * queue slot (if still waiting) and any in-flight work.
 */
export function scheduleCoverFetch(
  fetchFn: (signal: AbortSignal) => Promise<void>,
  options?: CoverFetchScheduleOptions,
): () => void {
  return scheduleCoverJob(fetchFn, options).cancel;
}

function processQueue() {
  const limit = getEffectiveConcurrency();
  let promoted = false;
  while (activeCount < limit && pendingQueue.length > 0) {
    let idx = pickNextJobIndex(activeVisibleCount === 0);
    if (idx < 0 && !promoted) {
      promoted = true;
      promoteVisiblePrefetchJobs();
      idx = pickNextJobIndex(activeVisibleCount === 0);
    }
    if (idx < 0) break;
    const [next] = pendingQueue.splice(idx, 1);
    if (!next || next.cancelled) continue;
    next.run();
  }
}

// Cache blob URLs with an LRU cap. Blob URLs retain their underlying binary
// data until explicitly revoked, so an unbounded cache leaks memory on large
// libraries.
const coverUrlCache = new Map<string, string>();
const coverBookPrefixByKey = new Map<string, string>();
const coverKeysByBook = new Map<string, Set<string>>();
const missingCoverCache = new Set<string>();
const missingBookPrefixByKey = new Map<string, string>();
const missingKeysByBook = new Map<string, Set<string>>();
const activeCoverConsumers = new Map<string, number>();
const coverCacheListeners = new Map<string, Set<() => void>>();

interface InFlightCover {
  consumers: Set<symbol>;
  cancel?: () => void;
  promote?: (order: number, element?: Element) => void;
}

const inFlightCovers = new Map<string, InFlightCover>();

function addKeyIndex(index: Map<string, Set<string>>, prefixMap: Map<string, string>, prefix: string, key: string) {
  prefixMap.set(key, prefix);
  let set = index.get(prefix);
  if (!set) {
    set = new Set();
    index.set(prefix, set);
  }
  set.add(key);
}

function removeKeyIndex(index: Map<string, Set<string>>, prefixMap: Map<string, string>, key: string) {
  const prefix = prefixMap.get(key);
  if (prefix === undefined) return;
  prefixMap.delete(key);
  const set = index.get(prefix);
  if (!set) return;
  set.delete(key);
  if (set.size === 0) index.delete(prefix);
}

function subscribeCoverCacheKey(cacheKey: string, listener: () => void): () => void {
  let set = coverCacheListeners.get(cacheKey);
  if (!set) {
    set = new Set();
    coverCacheListeners.set(cacheKey, set);
  }
  set.add(listener);
  return () => {
    const current = coverCacheListeners.get(cacheKey);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) coverCacheListeners.delete(cacheKey);
  };
}

function notifyCoverCacheListeners(key?: string) {
  if (key === undefined) {
    for (const listeners of coverCacheListeners.values()) {
      for (const listener of listeners) listener();
    }
    return;
  }
  const listeners = coverCacheListeners.get(key);
  if (!listeners) return;
  for (const listener of listeners) listener();
}

function getServerCoverUrlSnapshot(): string | null {
  return null;
}

type ObserverCallback = (entry: IntersectionObserverEntry) => void;
let sharedObserver: IntersectionObserver | null = null;
const observedElements = new Map<Element, ObserverCallback>();

function observeCoverElement(element: Element, callback: ObserverCallback): () => void {
  if (typeof IntersectionObserver === 'undefined') {
    return () => {};
  }
  if (!sharedObserver) {
    sharedObserver = new IntersectionObserver(
      (entries) => {
        // Batch all intersecting cards in this frame so visible cards enqueue ahead
        // of offscreen prefetch cards before dispatching queue slots.
        batchingQueue = true;
        try {
          for (const entry of entries) {
            observedElements.get(entry.target)?.(entry);
          }
        } finally {
          batchingQueue = false;
          processQueue();
        }
      },
      { root: null, rootMargin: COVER_ROOT_MARGIN, threshold: 0 }
    );
  }
  observedElements.set(element, callback);
  sharedObserver.observe(element);

  return () => {
    observedElements.delete(element);
    sharedObserver?.unobserve(element);
    if (observedElements.size === 0 && sharedObserver) {
      sharedObserver.disconnect();
      sharedObserver = null;
    }
  };
}

function isMissingCoverCached(cacheKey: string): boolean {
  if (!missingCoverCache.has(cacheKey)) return false;
  missingCoverCache.delete(cacheKey);
  missingCoverCache.add(cacheKey);
  return true;
}

function markMissingCoverCached(bookKeyPrefix: string, cacheKey: string) {
  missingCoverCache.delete(cacheKey);
  missingCoverCache.add(cacheKey);
  addKeyIndex(missingKeysByBook, missingBookPrefixByKey, bookKeyPrefix, cacheKey);
  while (missingCoverCache.size > MAX_CACHED_MISSING_COVERS) {
    const oldest = missingCoverCache.values().next().value as string | undefined;
    if (!oldest) break;
    missingCoverCache.delete(oldest);
    removeKeyIndex(missingKeysByBook, missingBookPrefixByKey, oldest);
  }
}

function touchCachedCoverUrl(cacheKey: string): string | undefined {
  const url = coverUrlCache.get(cacheKey);
  if (!url) return undefined;
  coverUrlCache.delete(cacheKey);
  coverUrlCache.set(cacheKey, url);
  return url;
}

function setCachedCoverUrl(bookKeyPrefix: string, cacheKey: string, url: string) {
  const missingForBook = missingKeysByBook.get(bookKeyPrefix);
  if (missingForBook) {
    for (const key of missingForBook) {
      missingCoverCache.delete(key);
      missingBookPrefixByKey.delete(key);
    }
    missingKeysByBook.delete(bookKeyPrefix);
  }
  const affectedKeys = new Set<string>([cacheKey]);
  const coversForBook = coverKeysByBook.get(bookKeyPrefix);
  if (coversForBook) {
    for (const key of [...coversForBook]) {
      if (key === cacheKey) continue;
      const cachedUrl = coverUrlCache.get(key);
      coverUrlCache.delete(key);
      removeKeyIndex(coverKeysByBook, coverBookPrefixByKey, key);
      if (cachedUrl) URL.revokeObjectURL(cachedUrl);
      affectedKeys.add(key);
    }
  }

  const existing = coverUrlCache.get(cacheKey);
  if (existing && existing !== url) URL.revokeObjectURL(existing);
  coverUrlCache.delete(cacheKey);
  coverUrlCache.set(cacheKey, url);
  addKeyIndex(coverKeysByBook, coverBookPrefixByKey, bookKeyPrefix, cacheKey);

  while (coverUrlCache.size > MAX_CACHED_COVERS) {
    let evictKey: string | undefined;
    for (const key of coverUrlCache.keys()) {
      if (!activeCoverConsumers.get(key)) {
        evictKey = key;
        break;
      }
    }
    if (!evictKey) {
      // Keep active covers mounted to avoid an eviction/refetch thrashing loop.
      break;
    }
    const evictedUrl = coverUrlCache.get(evictKey);
    coverUrlCache.delete(evictKey);
    removeKeyIndex(coverKeysByBook, coverBookPrefixByKey, evictKey);
    if (evictedUrl) URL.revokeObjectURL(evictedUrl);
    affectedKeys.add(evictKey);
  }

  for (const key of affectedKeys) notifyCoverCacheListeners(key);
}

export function clearCoverUrlCache() {
  for (const flight of inFlightCovers.values()) {
    flight.consumers.clear();
    flight.cancel?.();
  }
  inFlightCovers.clear();
  observedLinkBytesPerSec = null;
  for (const url of coverUrlCache.values()) {
    URL.revokeObjectURL(url);
  }
  coverUrlCache.clear();
  coverBookPrefixByKey.clear();
  coverKeysByBook.clear();
  missingCoverCache.clear();
  missingBookPrefixByKey.clear();
  missingKeysByBook.clear();
  notifyCoverCacheListeners();
}

registerAuthCacheReset(clearCoverUrlCache);

export function getCoverCacheSizeForTests() {
  return coverUrlCache.size;
}

/**
 * Lazy-loads a book cover URL using IntersectionObserver.
 * Deduplicates concurrent consumers for the same cover key, prioritizes
 * in-viewport cards ahead of the 240px prefetch band, cancels when all
 * consumers leave before completion, and adapts concurrency on slow links.
 */
export function useCoverUrl(
  bookId: string,
  coverVersion?: string,
  size?: 'thumb',
  enabled = true
): {
  coverUrl: string | null;
  ref: React.RefObject<HTMLDivElement | null>;
} {
  const generation = useSyncExternalStore(
    subscribeAccessGeneration,
    getAccessGeneration,
    () => null,
  );
  const bookKeyPrefix = `${generation ?? ''}:${bookId}:${size ?? 'full'}:`;
  const cacheKey = `${bookKeyPrefix}${coverVersion ?? ''}`;
  const ref = useRef<HTMLDivElement | null>(null);
  const subscribe = useCallback(
    (listener: () => void) => subscribeCoverCacheKey(cacheKey, listener),
    [cacheKey],
  );
  const cachedCoverUrl = useSyncExternalStore(
    subscribe,
    () => coverUrlCache.get(cacheKey) ?? null,
    getServerCoverUrlSnapshot
  );
  const coverUrl = enabled && generation === getAccessGeneration() ? cachedCoverUrl : null;

  useEffect(() => {
    if (!enabled) return;
    activeCoverConsumers.set(cacheKey, (activeCoverConsumers.get(cacheKey) ?? 0) + 1);
    return () => {
      const nextCount = (activeCoverConsumers.get(cacheKey) ?? 1) - 1;
      if (nextCount <= 0) {
        activeCoverConsumers.delete(cacheKey);
      } else {
        activeCoverConsumers.set(cacheKey, nextCount);
      }
    };
  }, [cacheKey, enabled]);

  useEffect(() => {
    if (!enabled) return;
    if (cachedCoverUrl) {
      touchCachedCoverUrl(cacheKey);
      return;
    }
    if (isMissingCoverCached(cacheKey)) {
      return;
    }

    const element = ref.current;
    if (!element) return;

    let disposed = false;
    const consumerToken = Symbol(cacheKey);
    let attachedFlight: InFlightCover | undefined;

    const stopFetch = () => {
      const flight = attachedFlight;
      if (!flight) return;
      attachedFlight = undefined;
      flight.consumers.delete(consumerToken);
      if (flight.consumers.size === 0) {
        if (inFlightCovers.get(cacheKey) === flight) {
          inFlightCovers.delete(cacheKey);
        }
        flight.cancel?.();
      }
    };

    const startFetch = (entry: IntersectionObserverEntry) => {
      if (disposed || generation !== getAccessGeneration()) return;
      if (coverUrlCache.has(cacheKey) || isMissingCoverCached(cacheKey)) return;

      const visible = isElementInViewport(element, entry.boundingClientRect);
      const order = visualOrder(entry.boundingClientRect);

      if (attachedFlight) {
        if (inFlightCovers.get(cacheKey) === attachedFlight) {
          if (visible) attachedFlight.promote?.(order, element);
          return;
        }
        attachedFlight = undefined;
      }

      const existing = inFlightCovers.get(cacheKey);
      if (existing) {
        existing.consumers.add(consumerToken);
        attachedFlight = existing;
        if (visible) existing.promote?.(order, element);
        return;
      }

      const consumers = new Set<symbol>([consumerToken]);
      const flight: InFlightCover = { consumers };
      attachedFlight = flight;
      inFlightCovers.set(cacheKey, flight);

      const scheduled = scheduleCoverJob(
        async (signal) => {
          const startedAt = typeof performance !== 'undefined' ? performance.now() : 0;
          const concurrentAtStart = activeCount;
          try {
            const blob = await api.fetchCover(bookId, size, signal, coverVersion);
            if (signal.aborted || flight.consumers.size === 0 || generation !== getAccessGeneration()) {
              return;
            }
            if (!blob) {
              markMissingCoverCached(bookKeyPrefix, cacheKey);
              return;
            }
            if (startedAt > 0 && typeof performance !== 'undefined') {
              recordCoverThroughput(blob.size, performance.now() - startedAt, concurrentAtStart);
            }
            if (coverUrlCache.has(cacheKey)) {
              touchCachedCoverUrl(cacheKey);
              return;
            }

            const url = URL.createObjectURL(blob);
            setCachedCoverUrl(bookKeyPrefix, cacheKey, url);
          } catch {
            // Transient failures (including 401 while rotating access) must not mark the cover missing.
          } finally {
            if (inFlightCovers.get(cacheKey) === flight) {
              inFlightCovers.delete(cacheKey);
            }
            if (attachedFlight === flight) {
              attachedFlight = undefined;
            }
          }
        },
        { prefetch: !visible, order, element },
      );

      flight.cancel = scheduled.cancel;
      flight.promote = scheduled.promote;
    };

    const unobserve = observeCoverElement(element, (entry) => {
      if (entry.isIntersecting) {
        startFetch(entry);
        return;
      }
      // Left the prefetch band before the cover was cached — free the slot.
      if (!coverUrlCache.has(cacheKey) && !isMissingCoverCached(cacheKey)) {
        stopFetch();
      }
    });

    return () => {
      disposed = true;
      unobserve();
      stopFetch();
    };
  }, [bookId, bookKeyPrefix, cachedCoverUrl, cacheKey, coverVersion, enabled, generation, size]);

  return { coverUrl, ref };
}
