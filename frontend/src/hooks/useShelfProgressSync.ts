import { useEffect, useState } from 'react';
import { getAccessGeneration } from '@/lib/library-access';
import { offlineProgressQueueKey, readOfflineQueue } from '@/lib/offline-progress-storage';

const INITIAL_RETRY_DELAY = 1000;
const MAX_RETRY_DELAY = 30000;

function isBrowserOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

type ReplayModule = Pick<typeof import('@/hooks/useProgress'), 'replayProgress'>;

const defaultLoadReplay = (): Promise<ReplayModule> => import('@/hooks/useProgress');

export function useShelfProgressSync(
  authenticated: boolean,
  refresh: () => void,
  loadReplay: () => Promise<ReplayModule> = defaultLoadReplay,
) {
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
      let retry = false;
      try {
        const { replayProgress } = await loadReplay();
        if (!canSync()) return;
        retry = (await replayProgress(
          generation,
          canSync,
          undefined,
          undefined,
          () => { changed = true; },
          (id) => { conflict ??= id; },
        )) ?? false;
      } catch {
        retry = true;
      } finally {
        running = false;
      }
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
  }, [authenticated, generation, key, loadReplay, refresh]);

  return { pending, conflictId };
}
