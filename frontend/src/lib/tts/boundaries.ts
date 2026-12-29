import type { TTSMark } from './types';

export interface TTSBoundary {
  o: number;
  d: number;
  t: string;
}

export interface TTSBoundaries {
  w?: TTSBoundary[];
  s?: TTSBoundary[];
}

const NORMALIZE_RE = /[\s\p{P}\p{S}\u00a0\u200b-\u200d\ufeff]+/gu;

function normalizeToken(value: string): string {
  return value.replace(NORMALIZE_RE, '').toLowerCase();
}

/**
 * Aligns reader TTSMarks monotonically to provider WordBoundary timestamps (falling
 * back to SentenceBoundary when words are absent). Returns start times in seconds
 * per mark, or null if alignment is insufficient.
 */
export function alignMarksToBoundaries(
  marks: readonly TTSMark[],
  boundaries: TTSBoundaries,
): number[] | null {
  if (!marks.length) return null;
  const events = boundaries.w?.length ? boundaries.w : boundaries.s;
  if (!events?.length) return null;

  // Build normalized character stream over provider events with start-time per char.
  const eventStarts: Array<{ start: number; end: number; sec: number }> = [];
  let stream = '';
  for (const ev of events) {
    const token = normalizeToken(ev.t);
    if (!token || !Number.isFinite(ev.o) || ev.o < 0) continue;
    eventStarts.push({ start: stream.length, end: stream.length + token.length, sec: ev.o / 1000 });
    stream += token;
  }
  if (!eventStarts.length || !stream.length) return null;

  const times: Array<number | null> = new Array(marks.length).fill(null);
  let cursor = 0;
  let eventIdx = 0;
  let matched = 0;

  for (let i = 0; i < marks.length; i += 1) {
    const norm = normalizeToken(marks[i].text);
    if (!norm) continue;
    // Bounded lookahead keeps alignment O(N) while recovering from minor tokenization diffs.
    const limit = Math.min(stream.length, cursor + Math.max(24, norm.length * 4));
    const found = stream.indexOf(norm, cursor);
    if (found < 0 || found >= limit) continue;

    while (eventIdx + 1 < eventStarts.length && eventStarts[eventIdx].end <= found) {
      eventIdx += 1;
    }
    times[i] = eventStarts[eventIdx].sec;
    cursor = found + norm.length;
    matched += 1;
  }

  if (matched === 0) return null;

  let firstMatchedIdx = -1;
  let lastMatchedIdx = -1;
  for (let i = 0; i < marks.length; i += 1) {
    if (times[i] !== null) {
      if (firstMatchedIdx < 0) firstMatchedIdx = i;
      lastMatchedIdx = i;
    }
  }

  // Fill matched marks and interior unmatched punctuation/gap marks monotonically.
  // Leave unmatched trailing marks at +Infinity so partial live boundaries never
  // clamp unarrived tail words to lastSec and jump the highlight to the end.
  const result = new Array<number>(marks.length).fill(Number.POSITIVE_INFINITY);
  let lastSec = 0;
  for (let i = firstMatchedIdx; i <= lastMatchedIdx; i += 1) {
    const t = times[i];
    if (t !== null) {
      lastSec = t >= lastSec ? t : lastSec;
    }
    result[i] = lastSec;
  }
  // Backfill leading unmatched marks with the first matched start time.
  for (let i = 0; i < firstMatchedIdx; i += 1) {
    result[i] = result[firstMatchedIdx];
  }
  return result;
}

export function findMarkIndexAtTime(startTimesSec: readonly number[], timeSec: number): number {
  if (!startTimesSec.length) return 0;
  let low = 0;
  let high = startTimesSec.length - 1;
  let best = 0;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    if (Number.isFinite(startTimesSec[mid]) && startTimesSec[mid] <= timeSec) {
      best = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

export function findSentenceStartTime(
  marks: readonly TTSMark[],
  startTimesSec: readonly number[],
  sentenceIndex: number,
): number | null {
  if (marks.length !== startTimesSec.length) return null;
  for (let i = 0; i < marks.length; i += 1) {
    if (marks[i].sentenceIndex === sentenceIndex) {
      const sec = startTimesSec[i];
      return Number.isFinite(sec) && sec >= 0 ? sec : null;
    }
  }
  return null;
}
