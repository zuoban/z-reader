import { accessStorageKey, getAccessGeneration } from '@/lib/library-access';
import { t } from '@/locales';
import type { Progress } from '@/lib/api';
import type { BookManifest, RenderedPDFPageText, RenderedSection } from '@/lib/types';

const COPY_PREFIX = 'z-reader-copy-v1-';
const INDEX = 'z-reader-offline-book:';
const STAGING = 'z-reader-downloading:';
const CHECKPOINT = 'z-reader-download-checkpoint:';
const TOKEN_RE = /^[a-f0-9-]{36}$/;
export const OFFLINE_BOOKS_CHANGED = 'z-reader-offline-books-changed';
export const DOWNLOAD_CHECKPOINT_STORAGE_PREFIX = CHECKPOINT;

export interface OfflineBook {
  id: string;
  token: string;
  title: string;
  author: string;
  format: string;
  hash?: string;
  paged: boolean;
  first: number;
  last: number;
  count: number;
  bytes: number;
  savedAt: number;
  progress?: Pick<Progress, 'cfi' | 'percentage' | 'updated_at'>;
}

export type OfflineDownloadCheckpointStatus = 'downloading' | 'paused' | 'failed';

export type CheckpointStorageFailureReason = 'quota' | 'security' | 'storage' | 'invalid';

export type SaveCheckpointResult =
  | { ok: true; checkpoint: OfflineDownloadCheckpoint; compacted?: boolean }
  | { ok: false; reason: CheckpointStorageFailureReason; error?: unknown };

export interface OfflineDownloadCheckpoint {
  id: string;
  token: string;
  title: string;
  author: string;
  format: string;
  hash?: string;
  paged: boolean;
  first: number;
  last: number;
  count: number;
  completedIndexes: number[];
  savedMedia: string[];
  bytes: number;
  status: OfflineDownloadCheckpointStatus;
  updatedAt: number;
  error?: string;
}

function indexKey(id: string) {
  return accessStorageKey(INDEX + id, getAccessGeneration());
}

function checkpointKey(id: string) {
  return accessStorageKey(CHECKPOINT + id, getAccessGeneration());
}

// A fresh namespace keeps a failed replacement from damaging the previous download.
// This marker also lets logout or deletion cancel an in-flight download in another tab.
function stagingKey(id: string) {
  return accessStorageKey(STAGING + id, getAccessGeneration());
}

function isValidCheckpoint(value: unknown, id: string): value is OfflineDownloadCheckpoint {
  if (!value || typeof value !== 'object') return false;
  const cp = value as Partial<OfflineDownloadCheckpoint>;
  if (
    cp.id !== id ||
    typeof cp.token !== 'string' ||
    !TOKEN_RE.test(cp.token) ||
    typeof cp.title !== 'string' ||
    typeof cp.author !== 'string' ||
    typeof cp.format !== 'string' ||
    typeof cp.paged !== 'boolean' ||
    !Number.isInteger(cp.first) ||
    !Number.isInteger(cp.last) ||
    !Number.isInteger(cp.count) ||
    cp.first! < 0 ||
    cp.last! < cp.first! ||
    cp.last! >= cp.count! ||
    !Array.isArray(cp.completedIndexes) ||
    !Array.isArray(cp.savedMedia) ||
    typeof cp.bytes !== 'number' ||
    !Number.isFinite(cp.bytes) ||
    cp.bytes < 0 ||
    typeof cp.updatedAt !== 'number' ||
    !Number.isFinite(cp.updatedAt) ||
    (cp.status !== 'downloading' && cp.status !== 'paused' && cp.status !== 'failed') ||
    (cp.hash !== undefined && typeof cp.hash !== 'string') ||
    (cp.error !== undefined && typeof cp.error !== 'string')
  ) {
    return false;
  }
  return (
    cp.completedIndexes.every(
      index => Number.isInteger(index) && index >= cp.first! && index <= cp.last!,
    ) &&
    cp.savedMedia.every(item => typeof item === 'string' && item.length > 0)
  );
}

export function getOfflineBook(id: string): OfflineBook | undefined {
  try {
    const raw = localStorage.getItem(indexKey(id));
    if (!raw) return;
    const book: OfflineBook = JSON.parse(raw);
    if (book.id === id && TOKEN_RE.test(book.token)) return book;
  } catch {
    // Restricted storage must not block online reading.
  }
}

export function listOfflineBooks() {
  const prefix = indexKey('');
  const books: OfflineBook[] = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(prefix)) continue;
      const book = getOfflineBook(key.slice(prefix.length));
      if (book) books.push(book);
    }
  } catch {
    return [];
  }
  return books.sort((a, b) => b.savedAt - a.savedAt);
}

export function getDownloadCheckpoint(id: string): OfflineDownloadCheckpoint | undefined {
  try {
    const raw = localStorage.getItem(checkpointKey(id));
    if (!raw) return;
    const parsed: unknown = JSON.parse(raw);
    if (isValidCheckpoint(parsed, id)) return parsed;
  } catch {
    // Restricted or corrupted storage must not block online reading.
  }
}

export function listDownloadCheckpoints(): OfflineDownloadCheckpoint[] {
  const prefix = checkpointKey('');
  const checkpoints: OfflineDownloadCheckpoint[] = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(prefix)) continue;
      const checkpoint = getDownloadCheckpoint(key.slice(prefix.length));
      if (checkpoint) checkpoints.push(checkpoint);
    }
  } catch {
    return [];
  }
  return checkpoints.sort((a, b) => b.updatedAt - a.updatedAt);
}

function isStorageQuotaError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const name = 'name' in error ? String(error.name) : '';
  const code = 'code' in error ? Number(error.code) : 0;
  return name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    code === 22 || code === 1014;
}

function isStorageSecurityError(error: unknown): boolean {
  return typeof error === 'object' && error !== null &&
    'name' in error && String(error.name) === 'SecurityError';
}

function classifyStorageFailure(error: unknown): Exclude<CheckpointStorageFailureReason, 'invalid'> {
  if (isStorageQuotaError(error)) return 'quota';
  if (isStorageSecurityError(error)) return 'security';
  return 'storage';
}

export function saveDownloadCheckpoint(checkpoint: OfflineDownloadCheckpoint): SaveCheckpointResult {
  const normalized: OfflineDownloadCheckpoint = {
    id: checkpoint.id,
    token: checkpoint.token,
    title: checkpoint.title,
    author: checkpoint.author,
    format: checkpoint.format,
    ...(checkpoint.hash !== undefined ? { hash: checkpoint.hash } : {}),
    paged: checkpoint.paged,
    first: checkpoint.first,
    last: checkpoint.last,
    count: checkpoint.count,
    completedIndexes: [...new Set(checkpoint.completedIndexes)]
      .filter(index => Number.isInteger(index) && index >= checkpoint.first && index <= checkpoint.last)
      .sort((a, b) => a - b),
    savedMedia: [...new Set(checkpoint.savedMedia)].filter(Boolean).sort(),
    bytes: Math.max(0, checkpoint.bytes),
    status: checkpoint.status,
    updatedAt: checkpoint.updatedAt,
    ...(checkpoint.error ? { error: checkpoint.error } : {}),
  };
  if (!isValidCheckpoint(normalized, normalized.id)) {
    return { ok: false, reason: 'invalid' };
  }
  const key = checkpointKey(normalized.id);
  const fullJson = JSON.stringify(normalized);
  try {
    localStorage.setItem(key, fullJson);
    changed();
    return { ok: true, checkpoint: normalized };
  } catch (error) {
    const reason = classifyStorageFailure(error);
    if (reason !== 'quota') {
      return { ok: false, reason, error };
    }
    // Recover from tight localStorage quota by trying progressively smaller valid payloads:
    // first drop error text, then omit savedMedia (resume re-verifies cached media from CacheStorage).
    const candidates: OfflineDownloadCheckpoint[] = [];
    if (normalized.error !== undefined) {
      const withoutError: OfflineDownloadCheckpoint = { ...normalized };
      delete withoutError.error;
      candidates.push(withoutError);
    }
    if (normalized.savedMedia.length > 0) {
      const minimal: OfflineDownloadCheckpoint = { ...normalized, savedMedia: [] };
      delete minimal.error;
      candidates.push(minimal);
    }
    let lastError: unknown = error;
    let lastLength = fullJson.length;
    for (const candidate of candidates) {
      const candidateJson = JSON.stringify(candidate);
      if (candidateJson.length >= lastLength) continue;
      try {
        localStorage.setItem(key, candidateJson);
        changed();
        return { ok: true, checkpoint: candidate, compacted: true };
      } catch (retryError) {
        lastError = retryError;
        lastLength = candidateJson.length;
        const retryReason = classifyStorageFailure(retryError);
        if (retryReason !== 'quota') {
          return { ok: false, reason: retryReason, error: retryError };
        }
      }
    }
    return { ok: false, reason: 'quota', error: lastError };
  }
}

export async function clearDownloadCheckpoint(id: string, discardCache = false): Promise<void> {
  const checkpoint = getDownloadCheckpoint(id);
  const cKey = checkpointKey(id);
  const sKey = stagingKey(id);
  let removed = false;
  let tokenToDiscard: string | undefined;
  try {
    if (localStorage.getItem(cKey) !== null) {
      localStorage.removeItem(cKey);
      removed = true;
    }
    if (checkpoint) {
      if (localStorage.getItem(sKey) === checkpoint.token) {
        localStorage.removeItem(sKey);
        removed = true;
      }
      if (discardCache && getOfflineBook(id)?.token !== checkpoint.token) {
        tokenToDiscard = checkpoint.token;
      }
    }
    if (removed) changed();
  } catch {
    // Restricted storage must not block cleanup.
  }
  if (tokenToDiscard) {
    try {
      await discardCopy(tokenToDiscard);
    } catch {
      // Best-effort cache cleanup.
    }
  }
}

export async function clearDownloadCheckpointForGeneration(
  id: string,
  generation: string | null,
  token?: string,
): Promise<void> {
  const cKey = accessStorageKey(CHECKPOINT + id, generation);
  const sKey = accessStorageKey(STAGING + id, generation);
  const tokens = new Set<string>();
  if (token) tokens.add(token);
  let removed = false;
  try {
    const rawCheckpoint = localStorage.getItem(cKey);
    if (rawCheckpoint !== null) {
      try {
        const parsed = JSON.parse(rawCheckpoint) as Partial<OfflineDownloadCheckpoint>;
        if (typeof parsed.token === 'string' && parsed.token) tokens.add(parsed.token);
      } catch {
        // Still remove corrupted entries.
      }
      localStorage.removeItem(cKey);
      removed = true;
    }
    const staged = localStorage.getItem(sKey);
    if (staged !== null && (!token || staged === token)) {
      if (staged) tokens.add(staged);
      localStorage.removeItem(sKey);
      removed = true;
    }
    if (removed) changed();
  } catch {
    // Restricted storage must not block invalidation cleanup.
  }
  for (const stale of tokens) {
    try {
      await discardCopy(stale);
    } catch {
      // Best-effort cache cleanup.
    }
  }
}

export function updateOfflinePosition(id: string, progress: Progress | null) {
  const book = getOfflineBook(id);
  if (!book) return;
  if (progress?.cfi) {
    const { cfi, percentage, updated_at } = progress;
    book.progress = { cfi, percentage, updated_at };
  } else {
    delete book.progress;
  }
  try {
    localStorage.setItem(indexKey(id), JSON.stringify(book));
  } catch {
    // An online save is still valid when the local copy cannot be refreshed.
  }
}

export function cacheName(token: string) {
  return COPY_PREFIX + token;
}

export function copyPath(token: string, path: string) {
  return `/_zr_read/${token}/${path}`;
}

export function hasOfflineSection(book: OfflineBook, index: number) {
  return index >= book.first && index <= book.last;
}

export async function readOfflinePart<T extends BookManifest | RenderedSection | RenderedPDFPageText>(
  book: OfflineBook, path: string, signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  const hit = await caches.match(copyPath(book.token, path), { cacheName: cacheName(book.token) });
  if (!hit) throw new Error(t('离线内容已被浏览器清理，请联网后重新保存'));
  const data = await hit.json() as T;
  signal?.throwIfAborted();
  if (getOfflineBook(book.id)?.token !== book.token) throw new Error(t('离线副本已更改，请重新打开'));
  return data;
}

function changed() {
  window.dispatchEvent(new Event(OFFLINE_BOOKS_CHANGED));
}

export async function discardCopy(token: string) {
  if (typeof caches !== 'undefined') await caches.delete(cacheName(token));
}

export function stageCopy(id: string, token: string) {
  const key = stagingKey(id);
  const abandoned = localStorage.getItem(key);
  const checkpoint = getDownloadCheckpoint(id);
  const published = getOfflineBook(id)?.token;
  const reusingCheckpoint = checkpoint?.token === token;
  localStorage.setItem(key, token);
  const toDiscard = new Set<string>();
  if (abandoned && abandoned !== token && abandoned !== published) {
    toDiscard.add(abandoned);
  }
  if (checkpoint && !reusingCheckpoint) {
    localStorage.removeItem(checkpointKey(id));
    changed();
    if (checkpoint.token !== token && checkpoint.token !== published) {
      toDiscard.add(checkpoint.token);
    }
  }
  for (const stale of toDiscard) void discardCopy(stale);
  return () => localStorage.getItem(key) === token;
}

export function releaseStage(id: string, token: string) {
  try {
    const key = stagingKey(id);
    if (localStorage.getItem(key) === token) localStorage.removeItem(key);
  } catch {
    // Restricted storage must not mask download errors or prevent cache cleanup.
  }
}

export function publishCopy(book: OfflineBook) {
  const previous = getOfflineBook(book.id);
  const checkpoint = getDownloadCheckpoint(book.id);
  localStorage.setItem(indexKey(book.id), JSON.stringify(book));
  const cKey = checkpointKey(book.id);
  if (localStorage.getItem(cKey) !== null) {
    localStorage.removeItem(cKey);
  }
  changed();
  const toDiscard = new Set<string>();
  if (previous && previous.token !== book.token) toDiscard.add(previous.token);
  if (checkpoint && checkpoint.token !== book.token) toDiscard.add(checkpoint.token);
  for (const stale of toDiscard) void discardCopy(stale);
}

export async function removeOfflineBook(id: string) {
  const book = getOfflineBook(id);
  const checkpoint = getDownloadCheckpoint(id);
  try {
    const sKey = stagingKey(id);
    const cKey = checkpointKey(id);
    const staging = localStorage.getItem(sKey);
    const hadCheckpoint = localStorage.getItem(cKey) !== null;
    if (staging) localStorage.removeItem(sKey);
    if (hadCheckpoint) localStorage.removeItem(cKey);
    if (book) localStorage.removeItem(indexKey(id));
    if (book || staging || hadCheckpoint) changed();
    const toDiscard = new Set<string>();
    if (staging) toDiscard.add(staging);
    if (checkpoint?.token) toDiscard.add(checkpoint.token);
    if (book?.token) toDiscard.add(book.token);
    for (const stale of toDiscard) await discardCopy(stale);
  } catch {
    // The browser may have revoked storage access during a server-side deletion.
  }
}

export function clearOfflineBooks() {
  try {
    const prefix = indexKey('');
    const staging = stagingKey('');
    const checkpoint = checkpointKey('');
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i);
      if (key?.startsWith(prefix) || key?.startsWith(staging) || key?.startsWith(checkpoint)) {
        localStorage.removeItem(key);
      }
    }
    changed();
  } catch {
    // The generation still rotates even if storage is blocked.
  }
  if (typeof caches !== 'undefined') {
    void caches.keys().then(names => Promise.all(names.filter(name => name.startsWith(COPY_PREFIX))
      .map(name => caches.delete(name)))).catch(() => {});
  }
}
