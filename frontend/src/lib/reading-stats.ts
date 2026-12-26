import { fetchApi, onAccessRotate } from '@/lib/auth-api';
import { accessStorageKey, getAccessGeneration } from '@/lib/library-access';
import { t } from '@/locales';

export interface ReadingStats {
  total_ms: number;
  days: Record<string, number>;
  books: { book_id: string; title: string; duration_ms: number }[];
}

interface Checkpoint {
  session_id: string;
  book_id: string;
  day: string;
  duration_ms: number;
}

const endpoint = '/api/reading-stats';
// History storage is purged by the existing explicit logout flow.
const prefix = 'z-reader-history:stats:v1:';
const maxPending = 1024;
const batchSize = 64;
const memory = new Map<string, string>();
onAccessRotate(() => memory.clear());

type Generation = string | null;

export function localReadingDay(date: Date) {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

function forget(key: string) {
  memory.delete(key);
  try {
    localStorage.removeItem(key);
  } catch {
    // Replaying the same checkpoint later is harmless.
  }
}

// A fresh key for each revision lets another tab acknowledge an earlier upload
// without removing a more recent checkpoint between a storage read and delete.
export function queueReadingTime(generation: Generation, point: Checkpoint, previous?: string) {
  const key = accessStorageKey(
    `${prefix}${point.day}:${point.session_id}:${point.duration_ms}`, generation,
  );
  try {
    localStorage.setItem(key, point.book_id);
    if (previous && previous !== key) forget(previous);
    // An offline reader can start many sessions without ever running sync.
    if (!previous && localStorage.length + memory.size > maxPending) pendingTimes(generation);
  } catch {
    // Preserve the last durable revision if the new one only fits in memory.
    memory.set(key, point.book_id);
    if (previous && previous !== key) memory.delete(previous);
    if (memory.size > maxPending) pendingTimes(generation);
  }
  return key;
}

function pendingTimes(generation: Generation) {
  const start = accessStorageKey(prefix, generation);
  const keys = new Map(memory);
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(start)) continue;
      const id = localStorage.getItem(key);
      if (id) keys.set(key, id);
    }
  } catch {
    // Use in-memory checkpoints while storage is blocked.
  }
  const pending: [string, Checkpoint][] = [];
  const oldest = new Date(Date.now() - 90 * 86_400_000).toISOString().slice(0, 10);
  const latest = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  for (const [key, book_id] of keys) {
    if (!key.startsWith(start)) {
      memory.delete(key);
      continue;
    }
    const [day, session_id, ms] = key.slice(start.length).split(':');
    const duration_ms = Number(ms);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day < oldest || day > latest ||
      !Number.isFinite(Date.parse(day)) || !new Date(day).toISOString().startsWith(day) ||
      !session_id || session_id.length > 64 || session_id.includes('\0') ||
      !Number.isInteger(duration_ms) || duration_ms <= 0 || duration_ms > 26 * 3_600_000 ||
      book_id.includes('\0') || book_id.length > 256) {
      forget(key);
      continue;
    }
    pending.push([key, { day, session_id, duration_ms, book_id }]);
  }
  if (pending.length > maxPending) {
    pending.sort(([a], [b]) => a.localeCompare(b));
    for (const [key] of pending.splice(0, pending.length - maxPending)) forget(key);
  }
  return pending;
}

let syncing: { generation: Generation; promise: Promise<boolean>; again: boolean } | undefined;

async function drain(generation: Generation) {
  do {
    if (getAccessGeneration() !== generation) return false;
    if (syncing?.generation === generation) syncing.again = false;
    const pending = pendingTimes(generation);
    for (let i = 0; i < pending.length; i += batchSize) {
      if (getAccessGeneration() !== generation || !navigator.onLine) return false;
      const batch = pending.slice(i, i + batchSize);
      try {
        await fetchApi(endpoint, {
          method: 'POST',
          body: JSON.stringify({ checkpoints: batch.map(([, point]) => point) }),
          keepalive: true,
        });
      } catch {
        return false;
      }
      for (const [key] of batch) forget(key);
    }
  } while (syncing?.generation === generation && syncing.again);
  return true;
}

export function syncReadingStats(generation: Generation): Promise<boolean> {
  if (getAccessGeneration() !== generation) return Promise.resolve(false);
  if (syncing?.generation === generation) {
    syncing.again = true;
    return syncing.promise;
  }
  const promise = drain(generation).finally(() => {
    if (syncing?.promise === promise) syncing = undefined;
  });
  syncing = { generation, promise, again: false };
  return promise;
}

export function getReadingStats(signal: AbortSignal) {
  return fetchApi<ReadingStats>(endpoint, { signal }, undefined, {
    emptyError: t('未收到阅读统计'),
  });
}
