import { describe, expect, it, vi } from 'vitest';
import {
  createPredictivePrefetcher,
  FAST_READING_WINDOW_MS,
} from '@/hooks/reader/predictivePrefetch';
import { deferred } from '@/test/deferred';
import type { BookManifest } from '@/lib/types';

function makeManifest(
  count: number,
  overrides: Partial<Pick<BookManifest, 'mode' | 'content_hash'>> = {},
  nonLinearIndices: number[] = [],
): Pick<BookManifest, 'mode' | 'sections' | 'content_hash'> {
  const nonLinear = new Set(nonLinearIndices);
  return {
    mode: overrides.mode ?? 'reflow',
    content_hash: overrides.content_hash ?? 'hash-v1',
    sections: Array.from({ length: count }, (_, index) => ({
      index,
      id: `s${index}`,
      label: `Chapter ${index + 1}`,
      weight: 100,
      linear: !nonLinear.has(index),
      start_frac: index / count,
      end_frac: (index + 1) / count,
    })),
  };
}

describe('predictivePrefetch', () => {
  it('prefetches only [currentIndex + 1] on initial open and never fetches backward or chapter 0', () => {
    const prefetcher = createPredictivePrefetcher({
      isConstrained: () => false,
      getAccessGeneration: () => 'gen-1',
    });
    const manifest = makeManifest(6);

    expect(
      prefetcher.computeCandidates({
        manifest,
        currentIndex: 2,
        isCached: () => false,
      }),
    ).toEqual([3]);

    expect(
      prefetcher.computeCandidates({
        manifest,
        currentIndex: 5,
        isCached: () => false,
      }),
    ).toEqual([]);
  });

  it('tracks forward/backward direction and fast-reading window (+1/+2 and -1/-2)', () => {
    let now = 1_000;
    const prefetcher = createPredictivePrefetcher({
      now: () => now,
      isConstrained: () => false,
      getAccessGeneration: () => 'gen-1',
    });
    const manifest = makeManifest(8);

    // 1st forward turn: normal forward -> [current + 1, current - 1] (if -1 uncached)
    prefetcher.recordTurn(1, now);
    expect(prefetcher.getState(now)).toMatchObject({
      hasUserTurn: true,
      direction: 1,
      isFast: false,
    });
    expect(
      prefetcher.computeCandidates({
        manifest,
        currentIndex: 3,
        isCached: (idx) => idx === 2,
      }),
    ).toEqual([4]);
    expect(
      prefetcher.computeCandidates({
        manifest,
        currentIndex: 3,
        isCached: () => false,
      }),
    ).toEqual([4, 2]);

    // 2nd consecutive forward turn within 12s: fast forward -> [current + 1, current + 2]
    now += 4_000;
    prefetcher.recordTurn(1, now);
    expect(prefetcher.getState(now).isFast).toBe(true);
    expect(
      prefetcher.computeCandidates({
        manifest,
        currentIndex: 3,
        isCached: () => false,
      }),
    ).toEqual([4, 5]);

    // After >12s with no turns, fast reading decays back to normal forward
    now += FAST_READING_WINDOW_MS + 1;
    expect(prefetcher.getState(now).isFast).toBe(false);
    expect(
      prefetcher.computeCandidates({
        manifest,
        currentIndex: 3,
        isCached: (idx) => idx === 2,
      }),
    ).toEqual([4]);

    // Reversing to backward resets fast streak -> normal backward [current - 1]
    prefetcher.recordTurn(-1, now);
    expect(prefetcher.getState(now)).toMatchObject({
      direction: -1,
      isFast: false,
    });
    expect(
      prefetcher.computeCandidates({
        manifest,
        currentIndex: 4,
        isCached: () => false,
      }),
    ).toEqual([3]);

    // 2nd consecutive backward turn within 12s -> fast backward [current - 1, current - 2]
    now += 3_000;
    prefetcher.recordTurn(-1, now);
    expect(prefetcher.getState(now)).toMatchObject({
      direction: -1,
      isFast: true,
    });
    expect(
      prefetcher.computeCandidates({
        manifest,
        currentIndex: 4,
        isCached: () => false,
      }),
    ).toEqual([3, 2]);
  });

  it('skips non-linear, out-of-range, cached, paged, and missing offline-copy sections', () => {
    let now = 1_000;
    const prefetcher = createPredictivePrefetcher({
      now: () => now,
      isConstrained: () => false,
      getAccessGeneration: () => 'gen-1',
    });

    // Paged books never use reflow speculative prefetch
    expect(
      prefetcher.computeCandidates({
        manifest: makeManifest(5, { mode: 'paged' }),
        currentIndex: 0,
        isCached: () => false,
      }),
    ).toEqual([]);

    // Fast forward with section 2 non-linear and section 3 missing from offline copy
    prefetcher.recordTurn(1, now);
    now += 1_000;
    prefetcher.recordTurn(1, now);

    const manifest = makeManifest(6, {}, [2]);
    expect(
      prefetcher.computeCandidates({
        manifest,
        currentIndex: 1,
        isCached: () => false,
      }),
    ).toEqual([3]);

    expect(
      prefetcher.computeCandidates({
        manifest,
        currentIndex: 1,
        isCached: () => false,
        hasOfflineCopySection: (idx) => idx !== 3,
      }),
    ).toEqual([]);

    // Already-cached section is skipped
    expect(
      prefetcher.computeCandidates({
        manifest: makeManifest(5),
        currentIndex: 1,
        isCached: (idx) => idx === 2,
      }),
    ).toEqual([3]);
  });

  it('suppresses all speculative prefetch on offline, saveData, or 2g/slow-2g networks and aborts active prefetches', () => {
    let constrained = false;
    const prefetcher = createPredictivePrefetcher({
      isConstrained: () => constrained,
      getAccessGeneration: () => 'gen-1',
    });
    const manifest = makeManifest(6);
    const pending = deferred<void>();
    const signals: AbortSignal[] = [];
    const prefetchSection = vi.fn((_idx: number, signal: AbortSignal) => {
      signals.push(signal);
      return pending.promise;
    });

    // Offline flag skips immediately
    expect(
      prefetcher.schedule({
        manifest,
        currentIndex: 0,
        mountEpoch: 1,
        offline: true,
        isCached: () => false,
        prefetchSection,
      }),
    ).toEqual([]);
    expect(prefetchSection).not.toHaveBeenCalled();

    // Start one speculative prefetch while online & unconstrained
    expect(
      prefetcher.schedule({
        manifest,
        currentIndex: 0,
        mountEpoch: 1,
        isCached: () => false,
        prefetchSection,
      }),
    ).toEqual([1]);
    expect(signals[0].aborted).toBe(false);

    // Network becomes constrained (saveData / 2g / slow-2g / navigator.onLine=false)
    constrained = true;
    expect(
      prefetcher.schedule({
        manifest,
        currentIndex: 1,
        mountEpoch: 1,
        isCached: () => false,
        prefetchSection,
      }),
    ).toEqual([]);
    expect(signals[0].aborted).toBe(true);
    expect(prefetcher.getState().inFlightCount).toBe(0);
    expect(prefetchSection).toHaveBeenCalledTimes(1);
    pending.resolve();
  });

  it('enforces strict concurrency quota (max 2 in-flight) and deduplicates in-flight sections', async () => {
    let now = 1_000;
    const prefetcher = createPredictivePrefetcher({
      now: () => now,
      maxConcurrency: 2,
      isConstrained: () => false,
      getAccessGeneration: () => 'gen-1',
    });
    const manifest = makeManifest(10);
    const gates = new Map<number, ReturnType<typeof deferred<void>>>();
    const prefetchSection = vi.fn((idx: number) => {
      const gate = deferred<void>();
      gates.set(idx, gate);
      return gate.promise;
    });

    // Fast forward at index 0 -> launches [1, 2]
    prefetcher.recordTurn(1, now);
    now += 1_000;
    prefetcher.recordTurn(1, now);

    expect(
      prefetcher.schedule({
        manifest,
        currentIndex: 0,
        mountEpoch: 1,
        isCached: () => false,
        prefetchSection,
      }),
    ).toEqual([1, 2]);
    expect(prefetcher.getState().inFlightCount).toBe(2);

    // Scheduling again while [1, 2] are still in flight must NOT launch a 3rd request
    expect(
      prefetcher.schedule({
        manifest,
        currentIndex: 2,
        mountEpoch: 1,
        isCached: () => false,
        prefetchSection,
      }),
    ).toEqual([]);
    expect(prefetchSection).toHaveBeenCalledTimes(2);

    // Resolving section 1 frees 1 slot -> now section 3 can start (max 2 in flight)
    gates.get(1)!.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(prefetcher.getState().inFlightCount).toBe(1);

    expect(
      prefetcher.schedule({
        manifest,
        currentIndex: 2,
        mountEpoch: 1,
        isCached: () => false,
        prefetchSection,
      }),
    ).toEqual([3]);
    expect(prefetcher.getState().inFlightCount).toBe(2);
    expect(prefetchSection).toHaveBeenCalledTimes(3);

    // Calling again for [3, 4] still respects cap of 2 and deduplicates index 3
    expect(
      prefetcher.schedule({
        manifest,
        currentIndex: 2,
        mountEpoch: 1,
        isCached: () => false,
        prefetchSection,
      }),
    ).toEqual([]);
    expect(prefetchSection).toHaveBeenCalledTimes(3);

    gates.get(2)!.resolve();
    gates.get(3)!.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(prefetcher.getState().inFlightCount).toBe(0);
  });

  it('aborts and ignores stale prefetches when mountEpoch, content_hash, or accessGeneration changes', async () => {
    let accessGeneration: string | null = 'gen-a';
    let currentState = { mountEpoch: 1, contentHash: 'hash-v1' as string | undefined };
    const prefetcher = createPredictivePrefetcher({
      isConstrained: () => false,
      getAccessGeneration: () => accessGeneration,
    });
    const onPrefetched = vi.fn();

    const startPrefetch = (epoch: number, hash: string, currentIndex: number) => {
      const gate = deferred<void>();
      let capturedSignal!: AbortSignal;
      const started = prefetcher.schedule({
        manifest: makeManifest(6, { content_hash: hash }),
        currentIndex,
        mountEpoch: epoch,
        isCached: () => false,
        prefetchSection: (_idx, signal) => {
          capturedSignal = signal;
          return gate.promise;
        },
        onPrefetched,
        getCurrentState: () => currentState,
      });
      return { started, gate, signal: capturedSignal };
    };

    // 1. mountEpoch change aborts old speculative prefetch and ignores late settlement
    const first = startPrefetch(1, 'hash-v1', 0);
    expect(first.started).toEqual([1]);
    currentState = { mountEpoch: 2, contentHash: 'hash-v1' };
    const second = startPrefetch(2, 'hash-v1', 0);
    expect(first.signal.aborted).toBe(true);
    expect(second.started).toEqual([1]);
    first.gate.resolve();
    await Promise.resolve();
    expect(onPrefetched).not.toHaveBeenCalled();

    // 2. content_hash change aborts old speculative prefetch and ignores late settlement
    currentState = { mountEpoch: 2, contentHash: 'hash-v2' };
    const third = startPrefetch(2, 'hash-v2', 0);
    expect(second.signal.aborted).toBe(true);
    expect(third.started).toEqual([1]);
    second.gate.resolve();
    await Promise.resolve();
    expect(onPrefetched).not.toHaveBeenCalled();

    // 3. accessGeneration change aborts old speculative prefetch and ignores late settlement
    accessGeneration = 'gen-b';
    const fourth = startPrefetch(2, 'hash-v2', 0);
    expect(third.signal.aborted).toBe(true);
    expect(fourth.started).toEqual([1]);
    third.gate.resolve();
    await Promise.resolve();
    expect(onPrefetched).not.toHaveBeenCalled();

    // 4. Valid settlement invokes onPrefetched cleanly
    fourth.gate.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(onPrefetched).toHaveBeenCalledExactlyOnceWith(1);

    // 5. Late accessGeneration change before settlement ignores completion even without another schedule()
    const fifth = startPrefetch(2, 'hash-v2', 2);
    expect(fifth.started).toEqual([3]);
    accessGeneration = 'gen-c';
    fifth.gate.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(onPrefetched).toHaveBeenCalledTimes(1);

    // 6. reset() clears turn history and aborts active prefetches
    prefetcher.recordTurn(1);
    prefetcher.recordTurn(1);
    expect(prefetcher.getState().isFast).toBe(true);
    prefetcher.reset();
    expect(prefetcher.getState()).toEqual({
      hasUserTurn: false,
      direction: 1,
      isFast: false,
      inFlightCount: 0,
    });
  });
});
