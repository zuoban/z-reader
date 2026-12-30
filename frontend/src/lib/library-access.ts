export const PERSONAL_LIBRARY = 'personal';
export const ACCESS_GENERATION_KEY = 'z-reader-library-access-generation';

let inMemoryGeneration: string | null = null;
let generationWriteFailed = false;
const generationListeners = new Set<() => void>();
const authCacheResetListeners = new Set<() => void>();
let sharedStorageHandler: ((event: StorageEvent) => void) | null = null;

export function registerAuthCacheReset(listener: () => void): () => void {
  authCacheResetListeners.add(listener);
  return () => {
    authCacheResetListeners.delete(listener);
  };
}

export function notifyAuthCacheReset(): void {
  for (const listener of authCacheResetListeners) {
    listener();
  }
}

export function newClientId(): string {
  // LAN readers over HTTP may have Web Crypto without randomUUID.
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

function notifyGenerationListeners(): void {
  for (const listener of generationListeners) {
    listener();
  }
}

export function subscribeAccessGeneration(listener: () => void): () => void {
  generationListeners.add(listener);
  if (typeof window === 'undefined') {
    return () => {
      generationListeners.delete(listener);
    };
  }
  if (!sharedStorageHandler) {
    sharedStorageHandler = (event: StorageEvent) => {
      if (event.key === ACCESS_GENERATION_KEY || event.key === null) {
        notifyGenerationListeners();
      }
    };
    window.addEventListener('storage', sharedStorageHandler);
  }
  return () => {
    generationListeners.delete(listener);
    if (generationListeners.size === 0 && sharedStorageHandler) {
      window.removeEventListener('storage', sharedStorageHandler);
      sharedStorageHandler = null;
    }
  };
}

export function getAccessGeneration(): string | null {
  if (typeof window === 'undefined') return null;
  if (!generationWriteFailed) {
    try {
      inMemoryGeneration = localStorage.getItem(ACCESS_GENERATION_KEY);
    } catch {
      // Use the last known access generation while storage is blocked.
    }
  }
  return inMemoryGeneration;
}

export function setAccessGeneration(generation: string): void {
  inMemoryGeneration = generation;
  try {
    localStorage.setItem(ACCESS_GENERATION_KEY, generation);
    generationWriteFailed = false;
  } catch {
    generationWriteFailed = true;
  }
  notifyGenerationListeners();
}

export function getOfflineLibrary(generation = getAccessGeneration()): string {
  return generation === null ? PERSONAL_LIBRARY : `${PERSONAL_LIBRARY}:${generation}`;
}

export function accessStorageKey(key: string, generation: string | null): string {
  return generation === null ? key : `z-reader-access:${generation}:${key}`;
}

export function recentSearchesKey(generation: string | null) {
  return accessStorageKey('z-reader-book-recent-searches', generation);
}

export function clearRecentSearches(generation: string | null) {
  try {
    sessionStorage.removeItem(recentSearchesKey(generation));
    if (generation !== null) sessionStorage.removeItem(recentSearchesKey(null));
  } catch {
    return;
  }
}
