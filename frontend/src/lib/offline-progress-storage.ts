import { accessStorageKey } from '@/lib/library-access';
import { t } from '@/locales';

const EXPIRED_PROGRESS_KEY = 'z-reader-expired-progress-generation';
const LOGOUT_PROGRESS_PREFIXES = [
  'z-reader-offline-progress:',
  'z-reader-progress-server-version:',
  'z-reader-history:',
  'z-reader-tts-session:',
];
const LOGOUT_PROGRESS_EXACT = new Set(['z-reader-offline-pending-sync-books']);

function stripAccessGenerationPrefix(key: string): string {
  if (!key.startsWith('z-reader-access:')) return key;
  const secondColon = key.indexOf(':', 'z-reader-access:'.length);
  return secondColon === -1 ? key : key.slice(secondColon + 1);
}

function clearLogoutProgressStorage(): void {
  try {
    const toRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (!key) continue;
      const base = stripAccessGenerationPrefix(key);
      if (
        LOGOUT_PROGRESS_EXACT.has(base) ||
        LOGOUT_PROGRESS_PREFIXES.some((prefix) => base.startsWith(prefix))
      ) {
        toRemove.push(key);
      }
    }
    for (const key of toRemove) {
      localStorage.removeItem(key);
    }
  } catch {
    // Ignore storage enumeration or deletion errors during logout.
  }
}

export function offlineProgressKey(bookId: string, generation: string | null) {
  return accessStorageKey(`z-reader-offline-progress:${bookId}`, generation);
}

export function offlineProgressQueueKey(generation: string | null) {
  return accessStorageKey('z-reader-offline-pending-sync-books', generation);
}

function loadQueue(key: string): string[] {
  const queue: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
  if (!Array.isArray(queue)) throw new TypeError(t('无效的离线进度队列'));
  const ids = new Set<string>();
  for (const id of queue) {
    if (typeof id !== 'string' || !id || id.trim() !== id || id === '.' || id === '..' ||
        /[/\\\p{Cc}\p{Cs}]/u.test(id)) continue;
    ids.add(id);
  }
  return [...ids];
}

export function readOfflineQueue(key: string): string[] {
  try {
    return loadQueue(key);
  } catch {
    return [];
  }
}

function expiredGeneration() {
  const raw = localStorage.getItem(EXPIRED_PROGRESS_KEY);
  if (raw === null) return undefined;
  try {
    const value: unknown = JSON.parse(raw);
    if (value === null || (typeof value === 'string' && value && !value.includes(':'))) {
      return value;
    }
  } catch {
    return undefined;
  }
}

function migrateQueue(previous: string | null, next: string) {
  const source = offlineProgressQueueKey(previous);
  const target = offlineProgressQueueKey(next);
  const destination = new Set(loadQueue(target));
  const copied = new Map<string, string>();
  const moved: string[] = [];
  try {
    for (const id of loadQueue(source)) {
      const snapshot = localStorage.getItem(offlineProgressKey(id, previous));
      if (snapshot === null) continue;
      const key = offlineProgressKey(id, next);
      if (localStorage.getItem(key) === null) {
        localStorage.setItem(key, snapshot);
        copied.set(key, snapshot);
      }
      destination.add(id);
      moved.push(id);
    }
    if (moved.length) localStorage.setItem(target, JSON.stringify([...destination]));
  } catch (error) {
    for (const [key, snapshot] of copied) {
      if (localStorage.getItem(key) === snapshot) localStorage.removeItem(key);
    }
    throw error;
  }
  localStorage.removeItem(EXPIRED_PROGRESS_KEY);
  localStorage.removeItem(source);
  for (const id of moved) localStorage.removeItem(offlineProgressKey(id, previous));
}

export function transitionOfflineProgress(
  current: string | null, next: string, reason: 'expired' | 'login' | 'logout',
): void {
  try {
    if (reason === 'logout') {
      localStorage.removeItem(EXPIRED_PROGRESS_KEY);
      clearLogoutProgressStorage();
      return;
    }
    const previous = expiredGeneration();
    if (reason === 'expired') {
      if (previous === undefined && loadQueue(offlineProgressQueueKey(current)).length) {
        localStorage.setItem(EXPIRED_PROGRESS_KEY, JSON.stringify(current));
      }
    } else if (previous === next) {
      localStorage.removeItem(EXPIRED_PROGRESS_KEY);
    } else if (previous !== undefined) {
      migrateQueue(previous, next);
    }
  } catch {
    // Browser storage can be blocked or full. Authentication must still complete.
  }
}
