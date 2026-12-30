import { isConstrainedNetwork } from '@/lib/api';
import { getAccessGeneration } from '@/lib/library-access';
import type { BookManifest } from '@/lib/types';

export type ReadingDirection = 1 | -1;

export const FAST_READING_WINDOW_MS = 12_000;
export const FAST_READING_TURN_THRESHOLD = 2;
export const MAX_SPECULATIVE_CONCURRENCY = 2;

export interface PredictivePrefetcherOptions {
  maxConcurrency?: number;
  fastWindowMs?: number;
  fastTurnThreshold?: number;
  now?: () => number;
  isConstrained?: () => boolean;
  getAccessGeneration?: () => string | null;
}

export interface PrefetchCandidateInput {
  manifest: Pick<BookManifest, 'mode' | 'sections' | 'content_hash'>;
  currentIndex: number;
  offline?: boolean;
  constrained?: boolean;
  isCached: (index: number) => boolean;
  hasOfflineCopySection?: (index: number) => boolean;
  now?: number;
}

export interface PrefetchScheduleRequest {
  manifest: Pick<BookManifest, 'mode' | 'sections' | 'content_hash'>;
  currentIndex: number;
  mountEpoch: number;
  offline?: boolean;
  isCached: (index: number) => boolean;
  hasOfflineCopySection?: (index: number) => boolean;
  prefetchSection: (index: number, signal: AbortSignal) => Promise<unknown>;
  onPrefetched?: (index: number) => void;
  getCurrentState?: () => {
    mountEpoch: number;
    contentHash: string | undefined;
  };
}

export interface PredictivePrefetchState {
  hasUserTurn: boolean;
  direction: ReadingDirection;
  isFast: boolean;
  inFlightCount: number;
}

interface InFlightPrefetch {
  index: number;
  controller: AbortController;
  mountEpoch: number;
  contentHash: string | undefined;
  accessGeneration: string | null;
}

export interface PredictivePrefetcher {
  recordTurn: (direction: ReadingDirection, timestamp?: number) => void;
  getState: (timestamp?: number) => PredictivePrefetchState;
  computeCandidates: (input: PrefetchCandidateInput) => number[];
  schedule: (request: PrefetchScheduleRequest) => number[];
  cancelAll: () => void;
  reset: () => void;
}

export function createPredictivePrefetcher(
  options: PredictivePrefetcherOptions = {},
): PredictivePrefetcher {
  const maxConcurrency = Math.max(1, options.maxConcurrency ?? MAX_SPECULATIVE_CONCURRENCY);
  const fastWindowMs = options.fastWindowMs ?? FAST_READING_WINDOW_MS;
  const fastTurnThreshold = Math.max(1, options.fastTurnThreshold ?? FAST_READING_TURN_THRESHOLD);
  const nowFn = options.now ?? (() => Date.now());
  const isConstrainedFn = options.isConstrained ?? isConstrainedNetwork;
  const getAccessGenerationFn = options.getAccessGeneration ?? getAccessGeneration;

  let hasUserTurn = false;
  let direction: ReadingDirection = 1;
  let recentTurnTimestamps: number[] = [];
  const inFlight = new Map<number, InFlightPrefetch>();

  function countRecentTurns(now: number): number {
    let count = 0;
    for (let i = recentTurnTimestamps.length - 1; i >= 0; i -= 1) {
      const delta = now - recentTurnTimestamps[i];
      if (delta >= 0 && delta <= fastWindowMs) {
        count += 1;
      }
    }
    return count;
  }

  function isFastReading(now: number): boolean {
    return hasUserTurn && countRecentTurns(now) >= fastTurnThreshold;
  }

  function recordTurn(nextDirection: ReadingDirection, timestamp = nowFn()): void {
    hasUserTurn = true;
    if (nextDirection !== direction) {
      direction = nextDirection;
      recentTurnTimestamps = [timestamp];
      return;
    }
    recentTurnTimestamps = recentTurnTimestamps.filter((ts) => {
      const delta = timestamp - ts;
      return delta >= 0 && delta <= fastWindowMs;
    });
    recentTurnTimestamps.push(timestamp);
    if (recentTurnTimestamps.length > fastTurnThreshold) {
      recentTurnTimestamps = recentTurnTimestamps.slice(-fastTurnThreshold);
    }
  }

  function cancelAll(): void {
    for (const entry of inFlight.values()) {
      entry.controller.abort();
    }
    inFlight.clear();
  }

  function reset(): void {
    cancelAll();
    hasUserTurn = false;
    direction = 1;
    recentTurnTimestamps = [];
  }

  function computeCandidates(input: PrefetchCandidateInput): number[] {
    if (input.manifest.mode !== 'reflow') return [];
    const constrained = input.constrained ?? isConstrainedFn();
    if (input.offline || constrained) return [];

    const total = input.manifest.sections.length;
    if (total === 0) return [];

    const now = input.now ?? nowFn();
    const fast = isFastReading(now);
    const current = input.currentIndex;

    let rawCandidates: number[];
    if (!hasUserTurn) {
      // Initial open: only warm the next chapter; never speculatively fetch backwards or chapter 0.
      rawCandidates = [current + 1];
    } else if (direction === 1) {
      rawCandidates = fast ? [current + 1, current + 2] : [current + 1, current - 1];
    } else {
      rawCandidates = fast ? [current - 1, current - 2] : [current - 1];
    }

    const selected: number[] = [];
    for (const idx of rawCandidates) {
      if (idx < 0 || idx >= total || idx === current) continue;
      if (selected.includes(idx)) continue;
      if (!input.manifest.sections[idx]?.linear) continue;
      if (input.isCached(idx)) continue;
      if (input.hasOfflineCopySection && !input.hasOfflineCopySection(idx)) continue;
      selected.push(idx);
    }
    return selected;
  }

  function schedule(request: PrefetchScheduleRequest): number[] {
    const accessGeneration = getAccessGenerationFn();
    const contentHash = request.manifest.content_hash;

    for (const [idx, entry] of inFlight) {
      if (
        entry.mountEpoch !== request.mountEpoch ||
        entry.contentHash !== contentHash ||
        entry.accessGeneration !== accessGeneration
      ) {
        entry.controller.abort();
        inFlight.delete(idx);
      }
    }

    const constrained = isConstrainedFn();
    if (request.offline || constrained) {
      cancelAll();
      return [];
    }

    const candidates = computeCandidates({
      manifest: request.manifest,
      currentIndex: request.currentIndex,
      offline: request.offline,
      constrained,
      isCached: request.isCached,
      hasOfflineCopySection: request.hasOfflineCopySection,
    });

    const started: number[] = [];
    for (const idx of candidates) {
      if (inFlight.has(idx)) continue;
      if (inFlight.size >= maxConcurrency) break;

      const controller = new AbortController();
      const entry: InFlightPrefetch = {
        index: idx,
        controller,
        mountEpoch: request.mountEpoch,
        contentHash,
        accessGeneration,
      };
      inFlight.set(idx, entry);
      started.push(idx);

      let pending: Promise<unknown>;
      try {
        pending = Promise.resolve(request.prefetchSection(idx, controller.signal));
      } catch {
        if (inFlight.get(idx) === entry) inFlight.delete(idx);
        started.pop();
        continue;
      }

      const releaseSlot = () => {
        if (inFlight.get(idx) === entry) {
          inFlight.delete(idx);
        }
      };

      void pending.then(
        () => {
          releaseSlot();
          if (controller.signal.aborted) return;
          const current = request.getCurrentState?.();
          if (
            current &&
            (current.mountEpoch !== entry.mountEpoch || current.contentHash !== entry.contentHash)
          ) {
            return;
          }
          if (getAccessGenerationFn() !== entry.accessGeneration) return;
          request.onPrefetched?.(idx);
        },
        () => {
          // Speculative prefetch errors are non-fatal and intentionally ignored.
          releaseSlot();
        },
      );
    }

    return started;
  }

  return {
    recordTurn,
    getState: (timestamp = nowFn()) => ({
      hasUserTurn,
      direction,
      isFast: isFastReading(timestamp),
      inFlightCount: inFlight.size,
    }),
    computeCandidates,
    schedule,
    cancelAll,
    reset,
  };
}
