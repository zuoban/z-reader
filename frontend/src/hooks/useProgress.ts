import { useEffect, useRef, useState, useCallback } from 'react';
import { ApiError, api, AUTH_EXPIRED_EVENT } from '@/lib/api';
import { ACCESS_GENERATION_KEY, accessStorageKey, getAccessGeneration } from '@/lib/library-access';
import { offlineProgressKey, offlineProgressQueueKey, readOfflineQueue } from '@/lib/offline-progress-storage';
import { getOfflineBook, updateOfflinePosition } from '@/lib/offline-books';
import type { Progress } from '@/lib/api';

type ProgressSnapshot = {
  cfi: string;
  percentage: number;
  updated_at?: string;
  device_id?: string;
  remote?: boolean;
};

export type ProgressSyncStatus = 'pending' | 'synced' | 'conflict' | 'local-error' | 'sync-error';

export interface ProgressConflict {
  local: ProgressSnapshot;
  remote: Progress | null;
}

type OfflineProgress = ProgressSnapshot & { expected_updated_at?: string | null };
type PendingProgress = Pick<ProgressSnapshot, 'cfi' | 'percentage'> & {
  bookId: string;
  offlineBase?: { expectedUpdatedAt: string | null };
};

const syncingBooks = new Set<string>();
const INITIAL_RETRY_DELAY = 1000;
const MAX_RETRY_DELAY = 30000;

type QueueSync = {
  flush: (immediate?: boolean) => void;
  retry: () => void;
};

interface UseProgressOptions {
  bookId: string;
  autoSaveInterval?: number;
  debounceDelay?: number;
  remoteSyncEnabled?: boolean;
}

let inMemoryDeviceId: string | null = null;

function safeGetStorageItem(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeSetStorageItem(key: string, value: string): boolean {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function safeRemoveStorageItem(key: string): boolean {
  try {
    localStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

// A response only settles the snapshot it sent, never an edit made while it was in flight.
function clearQueuedSnapshot(key: string, raw: string | null, queueKey: string, id: string) {
  if (safeGetStorageItem(key) !== raw || !safeRemoveStorageItem(key)) return false;
  const remaining = readOfflineQueue(queueKey).filter(book => book !== id);
  return safeSetStorageItem(queueKey, JSON.stringify(remaining));
}

function isBrowserOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

function parseOfflineProgress(raw: string | null): OfflineProgress | null {
  try {
    if (!raw) return null;
    const cached = JSON.parse(raw) as Partial<OfflineProgress>;
    if (!cached?.cfi) return null;
    return { ...cached, cfi: cached.cfi, percentage: cached.percentage ?? 0, remote: false };
  } catch {
    return null;
  }
}

function readOfflineProgressSnapshot(bookId: string, generation: string | null) {
  return parseOfflineProgress(safeGetStorageItem(offlineProgressKey(bookId, generation)));
}

// Persist the server version independently of the reading position, including across reloads.
function confirmedVersionKey(bookId: string, generation: string | null) {
  return accessStorageKey(`z-reader-progress-server-version:${bookId}`, generation);
}

function rememberServerVersion(bookId: string, progress: Progress | null, generation: string | null) {
  updateOfflinePosition(bookId, progress);
  if (progress?.cfi && progress.updated_at) {
    safeSetStorageItem(confirmedVersionKey(bookId, generation), progress.updated_at);
  } else if (!progress?.cfi) {
    safeRemoveStorageItem(confirmedVersionKey(bookId, generation));
  }
}

function progressPrecondition(version: string | null | undefined) {
  return version ? { expectedUpdatedAt: version } : { createOnly: true };
}

function getDeviceId() {
  const storageKey = 'z-reader-device-id';
  const existing = safeGetStorageItem(storageKey);
  if (existing) return existing;

  const next =
    inMemoryDeviceId ??
    (typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `device-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  if (!safeSetStorageItem(storageKey, next)) {
    inMemoryDeviceId = next;
  }
  return next;
}

function isPermanentProgressError(error: unknown) {
  return error instanceof ApiError && [400, 404, 410, 413, 422].includes(error.status);
}

function isTransientProgressError(error: unknown) {
  return !(error instanceof ApiError) ||
    error.status === 408 || error.status === 429 || (error.status >= 500 && error.status < 600);
}

async function loadProgressAfterConflict(bookId: string, error: ApiError) {
  const details = error.details as { progress?: Progress | null } | undefined;
  if (details?.progress === null || (details?.progress?.cfi && details.progress.updated_at)) {
    return details.progress;
  }
  return api.getProgress(bookId);
}

interface ReplayReader {
  id: string;
  conflict: { current: ProgressConflict | null };
  checkpoint: { current: string | null };
  pending: { current: PendingProgress | null };
  confirmVersion: (saved: Progress) => void;
  showConflict: (local: ProgressSnapshot, remote: Progress | null) => void;
  setSyncStatus: (status: ProgressSyncStatus) => void;
}

async function replayProgress(
  generation: string | null, canSync: () => boolean, reader?: ReplayReader, onlyBookId?: string,
  onSaved?: () => void, onConflict?: (id: string) => void,
) {
  const offlineQueueKey = offlineProgressQueueKey(generation);
  const queued = readOfflineQueue(offlineQueueKey);
  const queue = onlyBookId === undefined ? queued : queued.filter(id => id === onlyBookId);
  let retry = false;
  for (const id of queue) {
    if (!canSync()) break;
    const key = offlineProgressKey(id, generation);
    if (syncingBooks.has(key)) {
      // A previous reader may still be settling a write for this book.
      retry = true;
      continue;
    }
    syncingBooks.add(key);
    try {
      const raw = safeGetStorageItem(key);
      if (reader?.id === id && (reader.conflict.current || raw !== reader.checkpoint.current)) continue;
      const cached = parseOfflineProgress(raw);
      let outcome: ProgressSyncStatus = 'local-error';
      if (cached) {
        const version = cached.expected_updated_at ?? null;
        try {
          // Unversioned entries can create the first record, but cannot replace one.
          const saved = await api.saveProgress(id, cached.cfi, cached.percentage, {
            ...progressPrecondition(version),
            deviceId: cached.device_id || getDeviceId(),
          });
          if (getAccessGeneration() !== generation) return;
          if (reader?.id === id) reader.confirmVersion(saved);
          else rememberServerVersion(id, saved, generation);
          outcome = 'synced';
          onSaved?.();
          const pending = reader?.pending.current;
          if (pending?.bookId === id && pending.offlineBase?.expectedUpdatedAt === version) {
            pending.offlineBase.expectedUpdatedAt = saved.updated_at;
          }
          const newerRaw = safeGetStorageItem(key);
          const newer = parseOfflineProgress(newerRaw);
          if (reader?.id === id && newerRaw === reader.checkpoint.current && newerRaw !== raw &&
              newer && (newer.expected_updated_at ?? null) === version) {
            const advanced = JSON.stringify({ ...newer, expected_updated_at: saved.updated_at });
            if (safeSetStorageItem(key, advanced)) {
              reader.checkpoint.current = advanced;
              queue.push(id);
            }
          }
        } catch (error) {
          if (getAccessGeneration() !== generation) return;
          if (error instanceof ApiError && error.status === 409) {
            // A background replay has no UI for another book. Leave it queued
            // for that reader to resolve, and continue with the rest of the queue.
            if (reader?.id !== id) { onConflict?.(id); continue; }
            if (!canSync()) return;
            const latest = await loadProgressAfterConflict(id, error);
            if (!canSync()) return;
            reader.showConflict(parseOfflineProgress(reader.checkpoint.current) ?? cached, latest);
            continue;
          } else if (!isPermanentProgressError(error)) {
            throw error;
          } else {
            outcome = 'sync-error';
          }
        }
      }

      if (clearQueuedSnapshot(key, raw, offlineQueueKey, id) && reader?.id === id) {
        reader.setSyncStatus(outcome);
      }
    } catch (error) {
      console.error(`Failed to background sync progress for book ${id}:`, error);
      return isTransientProgressError(error);
    } finally {
      syncingBooks.delete(key);
    }
  }
  return retry;
}

export function useShelfProgressSync(authenticated: boolean, refresh: () => void) {
  const [generation] = useState(getAccessGeneration);
  const key = offlineProgressQueueKey(generation);
  const [pending, setPending] = useState(() => readOfflineQueue(key).length);
  const [conflictId, setConflictId] = useState<string>();
  useEffect(() => {
    let active = true;
    let running = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let delay = INITIAL_RETRY_DELAY;
    const current = () => active && generation === getAccessGeneration();
    const canSync = () => current() && authenticated && !isBrowserOffline();
    async function flush() {
      if (!current() || running) return;
      clearTimeout(timer);
      const count = readOfflineQueue(key).length;
      setPending(count);
      if (!count || !canSync()) return;
      running = true;
      let changed = false;
      let conflict: string | undefined;
      const retry = await replayProgress(generation, canSync, undefined, undefined,
        () => { changed = true; }, id => { conflict ??= id; });
      running = false;
      if (!current()) return;
      const remaining = readOfflineQueue(key);
      setPending(remaining.length);
      setConflictId(conflict);
      if (changed) refresh();
      if (retry && remaining.length && canSync()) {
        timer = setTimeout(flush, delay);
        delay = Math.min(delay * 2, MAX_RETRY_DELAY);
      }
    }
    const visible = () => { if (document.visibilityState === 'visible') void flush(); };
    const storage = (event: StorageEvent) => { if (event.key === key) void flush(); };
    window.addEventListener('storage', storage);
    window.addEventListener('online', flush);
    document.addEventListener('visibilitychange', visible);
    queueMicrotask(flush);
    return () => {
      active = false;
      clearTimeout(timer);
      window.removeEventListener('storage', storage);
      window.removeEventListener('online', flush);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [authenticated, generation, key, refresh]);
  return { pending, conflictId };
}

export function useProgress({
  bookId,
  autoSaveInterval = 5000,
  debounceDelay = 1000,
  remoteSyncEnabled = true,
}: UseProgressOptions) {
  const [generation] = useState(getAccessGeneration);
  const offlineQueueKey = offlineProgressQueueKey(generation);
  // Hydrate offline progress synchronously so the reader can open without waiting on network.
  const [initial] = useState(() => {
    const raw = safeGetStorageItem(offlineProgressKey(bookId, generation));
    const queued = parseOfflineProgress(raw);
    const confirmed = !queued && (!remoteSyncEnabled || isBrowserOffline())
      ? getOfflineBook(bookId)?.progress : undefined;
    const version = queued ? queued.expected_updated_at ?? null
      : confirmed?.updated_at ?? (isBrowserOffline() ? safeGetStorageItem(confirmedVersionKey(bookId, generation)) : null);
    return { cached: queued ?? confirmed ?? null, raw, version };
  });
  const [progress, setProgress] = useState<ProgressSnapshot | null>(initial.cached);
  // Only versions observed by this reader can authorize its next write. Other tabs
  // share both localStorage and the device ID, but have independent positions.
  const versionRef = useRef(initial.version);
  const checkpointRef = useRef(initial.raw);
  const [conflict, setConflict] = useState<ProgressConflict | null>(null);
  const conflictRef = useRef<ProgressConflict | null>(null);
  const [emptyProgressConfirmed, setEmptyProgressConfirmed] = useState(false);
  const confirmVersion = useCallback((data: Progress | null) => {
    versionRef.current = data?.cfi ? data.updated_at : null;
    rememberServerVersion(bookId, data, generation);
  }, [bookId, generation]);
  const [syncStatus, setSyncStatus] = useState<ProgressSyncStatus | null>(() =>
    progress && readOfflineQueue(offlineQueueKey).includes(bookId) ? 'pending' : null,
  );
  useEffect(() => {
    if (syncStatus !== 'synced') return;
    const timer = window.setTimeout(() => setSyncStatus(null), 3000);
    return () => window.clearTimeout(timer);
  }, [syncStatus]);

  const [completedLoad, setCompletedLoad] = useState<{
    bookId: string;
    remoteSyncEnabled: boolean;
  } | null>(null);
  const isLoading = progress === null &&
    (completedLoad?.bookId !== bookId || completedLoad.remoteSyncEnabled !== remoteSyncEnabled);
  const lastSavedRef = useRef<ProgressSnapshot | null>(progress);
  const pendingSaveRef = useRef<PendingProgress | null>(null);
  const activeSaveRef = useRef<{
    data: PendingProgress; version: string | null; checkpoint: string | null;
  } | null>(null);
  const queueSyncRef = useRef<QueueSync | null>(null);
  const flushPendingRef = useRef<((force?: boolean) => void) | null>(null);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleAutoSaveRef = useRef<(() => void) | null>(null);
  const applyLoadedProgress = useCallback((data: {
    cfi: string;
    percentage: number;
    updated_at?: string;
    device_id?: string;
  }) => {
    if (!data.cfi) return;
    const snapshot = {
      cfi: data.cfi,
      percentage: data.percentage,
      updated_at: data.updated_at,
      device_id: data.device_id,
      remote: true,
    };
    setProgress(snapshot);
    lastSavedRef.current = snapshot;
  }, []);

  const hasMeaningfulChange = useCallback((data: { cfi: string; percentage: number }) => {
    const lastSaved = lastSavedRef.current;
    if (!lastSaved) return true;
    return (
      data.cfi !== lastSaved.cfi ||
      Math.abs(data.percentage - lastSaved.percentage) >= 1
    );
  }, []);

  const persistOfflineProgress = useCallback((
    data: PendingProgress,
    version = versionRef.current,
    keepPending = false,
  ) => {
    if (getAccessGeneration() !== generation) return null;
    const key = offlineProgressKey(bookId, generation);
    const previous = safeGetStorageItem(key);
    const cached = parseOfflineProgress(previous);
    const queue = readOfflineQueue(offlineQueueKey);
    const alreadyQueued = queue.includes(bookId);
    const offlineSnapshot: OfflineProgress = {
      cfi: data.cfi,
      percentage: data.percentage,
      updated_at: new Date().toISOString(),
      device_id: getDeviceId(),
      remote: false,
      // Keep the original base even if a later GET has observed a newer version.
      expected_updated_at: data.offlineBase
        ? data.offlineBase.expectedUpdatedAt
        : alreadyQueued && cached ? cached.expected_updated_at ?? null : version,
    };

    const raw = JSON.stringify(offlineSnapshot);
    // Do not replace an unacknowledged checkpoint created by another tab.
    const stored = (!cached || previous === checkpointRef.current) && safeSetStorageItem(key, raw);
    if (stored) checkpointRef.current = raw;
    const queued = stored && (alreadyQueued ||
      safeSetStorageItem(offlineQueueKey, JSON.stringify([...queue, bookId])));
    setSyncStatus(queued ? 'pending' : 'local-error');

    lastSavedRef.current = offlineSnapshot;
    setProgress(offlineSnapshot);
    if (!keepPending && queued && pendingSaveRef.current === data) pendingSaveRef.current = null;
    return stored ? raw : null;
  }, [bookId, generation, offlineQueueKey]);

  const showConflict = useCallback((local: ProgressSnapshot, remote: Progress | null) => {
    const pending = pendingSaveRef.current;
    if (pending) persistOfflineProgress(pending);
    const choice = { local: pending ?? local, remote };
    conflictRef.current = choice;
    setConflict(choice);
    setProgress({ ...choice.local, remote: false });
    setSyncStatus('conflict');
  }, [persistOfflineProgress]);

  const syncOfflineProgressQueue = useCallback((canSync: () => boolean, onlyBookId?: string) =>
    replayProgress(generation, canSync, {
      id: bookId, conflict: conflictRef, checkpoint: checkpointRef, pending: pendingSaveRef,
      confirmVersion, showConflict, setSyncStatus,
    }, onlyBookId), [bookId, generation, confirmVersion, showConflict]);

  const saveProgress = useCallback(async (data: PendingProgress, force = false) => {
    if (getAccessGeneration() !== generation) return;
    if (data.bookId !== bookId || activeSaveRef.current || (!force && !hasMeaningfulChange(data))) {
      return;
    }

    const key = offlineProgressKey(bookId, generation);
    const canSync = remoteSyncEnabled && !isBrowserOffline();
    if (conflictRef.current) return;
    const queuedHere = readOfflineQueue(offlineQueueKey).includes(bookId) &&
      safeGetStorageItem(key) === checkpointRef.current;
    if (!canSync || syncingBooks.has(key) || queuedHere) {
      persistOfflineProgress(data);
      if (canSync) queueSyncRef.current?.flush();
      return;
    }

    const version = data.offlineBase ? data.offlineBase.expectedUpdatedAt : versionRef.current;
    const active = {
      data, version, checkpoint: force ? persistOfflineProgress(data, version, true) : null,
    };
    activeSaveRef.current = active;
    syncingBooks.add(key);
    const settleCheckpoint = () => {
      if (active.checkpoint !== null) {
        clearQueuedSnapshot(key, active.checkpoint, offlineQueueKey, bookId);
      }
    };
    let replayAfterSave = false;
    const latestPending = () => pendingSaveRef.current?.bookId === bookId
      ? pendingSaveRef.current
      : data;
    try {
      const saved = await api.saveProgress(bookId, data.cfi, data.percentage, {
        ...progressPrecondition(version),
        deviceId: getDeviceId(),
      });
      if (getAccessGeneration() !== generation) return;
      confirmVersion(saved);
      settleCheckpoint();
      const hasQueuedProgress = readOfflineQueue(offlineQueueKey).includes(bookId);
      if (hasQueuedProgress) {
        const queued = readOfflineProgressSnapshot(bookId, generation);
        if (queued && safeGetStorageItem(key) === checkpointRef.current &&
            (queued.expected_updated_at ?? null) === version) {
          const advanced = JSON.stringify({ ...queued, expected_updated_at: saved.updated_at });
          if (safeSetStorageItem(key, advanced)) {
            checkpointRef.current = advanced;
            replayAfterSave = true;
          }
        }
      }
      if (!hasQueuedProgress) {
        setSyncStatus((status) => status === 'pending' || status === 'local-error' ||
          status === 'conflict' || status === 'sync-error' ? 'synced' : status);
      }
      const snapshot = {
        cfi: saved.cfi,
        percentage: saved.percentage,
        updated_at: saved.updated_at,
        device_id: saved.device_id,
        remote: false,
      };
      lastSavedRef.current = snapshot;
      if (pendingSaveRef.current === data) {
        pendingSaveRef.current = null;
        setProgress(snapshot);
      }
    } catch (err) {
      if (getAccessGeneration() !== generation) return;
      if (err instanceof ApiError && err.status === 409) {
        try {
          const latest = await loadProgressAfterConflict(bookId, err);
          if (getAccessGeneration() !== generation) return;
          showConflict(parseOfflineProgress(checkpointRef.current) ?? data, latest);
        } catch (loadErr) {
          console.error('Failed to load latest progress after conflict:', loadErr);
          if (!readOfflineQueue(offlineQueueKey).includes(bookId)) {
            persistOfflineProgress(latestPending(), version);
          }
          if (isTransientProgressError(loadErr)) queueSyncRef.current?.retry();
        }
        return;
      }

      console.error('Failed to save progress remotely:', err);
      if (!isPermanentProgressError(err)) {
        if (!readOfflineQueue(offlineQueueKey).includes(bookId)) {
          persistOfflineProgress(latestPending(), version);
        } else if (active.checkpoint !== null && pendingSaveRef.current === data) {
          pendingSaveRef.current = null;
        }
        if (isTransientProgressError(err)) queueSyncRef.current?.retry();
      } else {
        settleCheckpoint();
        setSyncStatus('sync-error');
      }
    } finally {
      activeSaveRef.current = null;
      syncingBooks.delete(key);
      if (replayAfterSave) {
        const queueSync = queueSyncRef.current;
        if (queueSync) {
          queueSync.flush();
        } else {
          // Returning to the shelf unmounts the reader before this request settles.
          void syncOfflineProgressQueue(
            () => !isBrowserOffline() && getAccessGeneration() === generation,
            bookId,
          );
        }
      } else if (pendingSaveRef.current) {
        scheduleAutoSaveRef.current?.();
      }
    }
  }, [bookId, confirmVersion, generation, hasMeaningfulChange, offlineQueueKey,
    persistOfflineProgress, remoteSyncEnabled, showConflict, syncOfflineProgressQueue]);

  // 防抖保存 - 避免快速翻页时频繁请求
  const debouncedSave = useCallback((data: PendingProgress) => {
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
    }
    debounceTimerRef.current = setTimeout(() => {
      if (pendingSaveRef.current === data) void saveProgress(data);
    }, debounceDelay);
  }, [saveProgress, debounceDelay]);

  const loadProgress = useCallback(async (signal: AbortSignal) => {
    if (signal.aborted || getAccessGeneration() !== generation) return;
    if (!remoteSyncEnabled || isBrowserOffline()) {
      const offline = readOfflineProgressSnapshot(bookId, generation);
      if (offline && pendingSaveRef.current?.bookId !== bookId) {
        setProgress(offline);
        lastSavedRef.current = offline;
      }
      setCompletedLoad({ bookId, remoteSyncEnabled });
      return;
    }

    const versionBeforeLoad = versionRef.current;
    try {
      const data = await api.getProgress(bookId, signal, 'open');
      if (signal.aborted || getAccessGeneration() !== generation) return;
      // A save or replay may have completed while this GET was in flight.
      if (versionRef.current === versionBeforeLoad && !conflictRef.current &&
          !activeSaveRef.current && !readOfflineQueue(offlineQueueKey).includes(bookId)) {
        const pending = pendingSaveRef.current;
        if (pending && data.cfi && data.updated_at !== versionBeforeLoad) {
          showConflict(pending, data);
        } else if (!pending) {
          const cached = parseOfflineProgress(checkpointRef.current);
          const parsedRemote = data.updated_at ? Date.parse(data.updated_at) : 0;
          const parsedCached = cached?.updated_at ? Date.parse(cached.updated_at) : 0;
          const remoteTime = Number.isFinite(parsedRemote) ? parsedRemote : 0;
          const cachedTime = Number.isFinite(parsedCached) ? parsedCached : 0;
          if (cached && (!data.cfi || cachedTime > remoteTime)) {
            setProgress(cached);
            lastSavedRef.current = cached;
          } else {
            confirmVersion(data);
            setEmptyProgressConfirmed(!data.cfi);
            applyLoadedProgress(data);
          }
        }
      }
    } catch (err) {
      if (signal.aborted || getAccessGeneration() !== generation) return;
      console.error('Failed to load progress from server:', err);
      const cached = readOfflineProgressSnapshot(bookId, generation);
      if (cached && !pendingSaveRef.current) {
        setProgress(cached);
        lastSavedRef.current = cached;
      }
    }
    setCompletedLoad({ bookId, remoteSyncEnabled });
  }, [applyLoadedProgress, bookId, confirmVersion, generation, offlineQueueKey,
    remoteSyncEnabled, showConflict]);

  useEffect(() => {
    const controller = new AbortController();
    queueMicrotask(() => {
      void loadProgress(controller.signal);
    });
    return () => controller.abort();
  }, [loadProgress]);

  useEffect(() => {
    if (!remoteSyncEnabled) return;

    let active = true;
    let running = false;
    let queuedDuringReplay = false;
    let retryDelay = INITIAL_RETRY_DELAY;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const canSync = () => active && !isBrowserOffline() && getAccessGeneration() === generation;

    function clearRetry() {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    }

    function retry() {
      if (!canSync() || timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        flush();
      }, retryDelay);
      retryDelay = Math.min(retryDelay * 2, MAX_RETRY_DELAY);
    }

    async function flush(immediate = false) {
      if (!canSync()) return;
      if (running) {
        if (!immediate) queuedDuringReplay = true;
        return;
      }
      if (timer !== null && !immediate) return;
      clearRetry();
      running = true;
      queuedDuringReplay = false;
      const shouldRetry = await syncOfflineProgressQueue(canSync);
      running = false;
      if (!canSync()) return;
      if (!readOfflineQueue(offlineQueueKey).length) {
        clearRetry();
        retryDelay = INITIAL_RETRY_DELAY;
      } else if (shouldRetry || queuedDuringReplay) {
        retry();
      } else if (timer === null) {
        retryDelay = INITIAL_RETRY_DELAY;
      }
    }

    const handleOnline = () => {
      void flush(true);
      if (pendingSaveRef.current && !conflictRef.current) flushPendingRef.current?.(true);
    };
    const handleOffline = () => {
      clearRetry();
      retryDelay = INITIAL_RETRY_DELAY;
    };
    const handleAccessChange = () => {
      if (getAccessGeneration() !== generation) clearRetry();
    };
    const handleStorage = (event: StorageEvent) => {
      if (event.key === ACCESS_GENERATION_KEY || event.key === null) handleAccessChange();
    };
    queueSyncRef.current = { flush, retry };
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    window.addEventListener(AUTH_EXPIRED_EVENT, handleAccessChange);
    window.addEventListener('storage', handleStorage);
    handleOnline();
    return () => {
      active = false;
      queueSyncRef.current = null;
      clearRetry();
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener(AUTH_EXPIRED_EVENT, handleAccessChange);
      window.removeEventListener('storage', handleStorage);
    };
  }, [generation, offlineQueueKey, remoteSyncEnabled, syncOfflineProgressQueue]);

  useEffect(() => {
    if (!remoteSyncEnabled) return;
    let active = true;
    let inFlight = false;
    const refreshRemoteProgress = async () => {
      if (!active || inFlight || conflictRef.current || isBrowserOffline() ||
          getAccessGeneration() !== generation) return;
      if (readOfflineQueue(offlineQueueKey).includes(bookId)) {
        queueSyncRef.current?.flush(true);
        return;
      }
      if (!lastSavedRef.current || activeSaveRef.current || pendingSaveRef.current) return;
      const versionBeforeRefresh = versionRef.current;
      inFlight = true;
      try {
        const latest = await api.getProgress(bookId);
        if (!active || getAccessGeneration() !== generation || pendingSaveRef.current ||
            activeSaveRef.current || conflictRef.current ||
            versionRef.current !== versionBeforeRefresh) return;
        if (!latest.cfi || !latest.updated_at || readOfflineQueue(offlineQueueKey).includes(bookId)) return;

        const lastSaved = lastSavedRef.current;
        const parsedLatest = Date.parse(latest.updated_at);
        const parsedLastSaved = lastSaved?.updated_at ? Date.parse(lastSaved.updated_at) : 0;
        const latestTime = Number.isFinite(parsedLatest) ? parsedLatest : 0;
        const lastSavedTime = Number.isFinite(parsedLastSaved) ? parsedLastSaved : 0;
        if (
          latestTime >= lastSavedTime && latest.updated_at !== versionBeforeRefresh &&
          latest.device_id !== getDeviceId()
        ) {
          confirmVersion(latest);
          applyLoadedProgress(latest);
        }
      } catch (err) {
        console.error('Failed to refresh remote progress:', err);
      } finally {
        inFlight = false;
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void refreshRemoteProgress();
      }
    };

    window.addEventListener('focus', refreshRemoteProgress);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      active = false;
      window.removeEventListener('focus', refreshRemoteProgress);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [applyLoadedProgress, bookId, confirmVersion, generation, offlineQueueKey, remoteSyncEnabled]);

  // 定时保存 - 仅在存在未保存进度时启动一次性计时器
  const scheduleAutoSave = useCallback(() => {
    if (autoSaveTimerRef.current !== null || !pendingSaveRef.current || activeSaveRef.current) {
      return;
    }
    autoSaveTimerRef.current = setTimeout(() => {
      autoSaveTimerRef.current = null;
      if (pendingSaveRef.current && !activeSaveRef.current) {
        debouncedSave(pendingSaveRef.current);
      }
    }, autoSaveInterval);
  }, [autoSaveInterval, debouncedSave]);

  useEffect(() => {
    scheduleAutoSaveRef.current = scheduleAutoSave;
    if (pendingSaveRef.current && !activeSaveRef.current) {
      scheduleAutoSave();
    }

    return () => {
      if (autoSaveTimerRef.current !== null) {
        clearTimeout(autoSaveTimerRef.current);
        autoSaveTimerRef.current = null;
      }
      if (debounceTimerRef.current !== null) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
    };
  }, [scheduleAutoSave]);

  const flushPending = useCallback((force = false) => {
    if (getAccessGeneration() !== generation) return;
    const pending = pendingSaveRef.current;
    if (pending?.bookId !== bookId) return;
    const active = activeSaveRef.current;
    if (active) {
      if (pending.cfi === active.data.cfi && pending.percentage === active.data.percentage) {
        if (active.checkpoint === null || pending !== active.data) {
          active.checkpoint = persistOfflineProgress(pending, active.version, true);
        }
        pendingSaveRef.current = active.data;
      } else {
        persistOfflineProgress(pending, active.version);
      }
      return;
    }
    const lastSaved = lastSavedRef.current;
    if (force || !lastSaved || pending.cfi !== lastSaved.cfi ||
      pending.percentage !== lastSaved.percentage) {
      void saveProgress(pending, true);
    }
  }, [bookId, generation, persistOfflineProgress, saveProgress]);

  useEffect(() => {
    flushPendingRef.current = flushPending;
  }, [flushPending]);

  useEffect(() => {
    const handlePageHide = () => flushPending();
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') flushPending();
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', handlePageHide);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', handlePageHide);
    };
  }, [flushPending]);

  useEffect(() => {
    return () => {
      flushPendingRef.current?.();
    };
  }, []);

  const updateProgress = useCallback((cfi: string, percentage: number) => {
    if (getAccessGeneration() !== generation) return;
    setProgress({ cfi, percentage });
    const pending: PendingProgress = { bookId, cfi, percentage };
    if (!remoteSyncEnabled || isBrowserOffline()) {
      pending.offlineBase = { expectedUpdatedAt: versionRef.current };
    }
    pendingSaveRef.current = pending;
    if (conflictRef.current) {
      showConflict(pending, conflictRef.current.remote);
      return;
    }
    scheduleAutoSaveRef.current?.();
  }, [bookId, generation, remoteSyncEnabled, showConflict]);

  const saveNow = useCallback(() => {
    // 清理计时器，立即保存
    if (autoSaveTimerRef.current !== null) {
      clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = null;
    }
    if (debounceTimerRef.current !== null) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    flushPending(true);
  }, [flushPending]);

  const resolveConflict = useCallback((choice: 'local' | 'remote') => {
    const current = conflictRef.current;
    if (!current || generation !== getAccessGeneration()) return false;
    const { remote, local } = current;
    if (choice === 'remote' && !remote?.cfi) return false;
    const key = offlineProgressKey(bookId, generation);
    if (checkpointRef.current && checkpointRef.current === safeGetStorageItem(key) &&
        !clearQueuedSnapshot(key, checkpointRef.current, offlineQueueKey, bookId)) {
      setSyncStatus('local-error');
      return false;
    }
    checkpointRef.current = null;
    conflictRef.current = null;
    setConflict(null);
    pendingSaveRef.current = null;
    confirmVersion(remote);
    if (choice === 'remote' && remote) {
      applyLoadedProgress(remote);
      setSyncStatus('synced');
    } else {
      setSyncStatus(null);
      pendingSaveRef.current = { bookId, cfi: local.cfi, percentage: local.percentage };
      saveNow();
    }
    return true;
  }, [applyLoadedProgress, bookId, confirmVersion, generation, offlineQueueKey, saveNow]);

  return {
    progress, isLoading, emptyProgressConfirmed, syncStatus, conflict, resolveConflict,
    updateProgress, saveNow,
  };
}
