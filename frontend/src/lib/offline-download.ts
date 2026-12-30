import { api } from '@/lib/api';
import { ApiError, assertCurrentAccess, fetchApi, requestApi } from '@/lib/auth-api';
import { getAccessGeneration, subscribeAccessGeneration } from '@/lib/library-access';
import {
  cacheName,
  clearDownloadCheckpoint,
  clearDownloadCheckpointForGeneration,
  copyPath,
  discardCopy,
  getDownloadCheckpoint,
  getOfflineBook,
  publishCopy,
  releaseStage,
  saveDownloadCheckpoint,
  stageCopy,
} from '@/lib/offline-books';
import { t } from '@/locales';
import type {
  CheckpointStorageFailureReason,
  OfflineBook,
  OfflineDownloadCheckpoint,
  SaveCheckpointResult,
} from '@/lib/offline-books';
import type { BookManifest, RenderedSection } from '@/lib/types';

const MIN_FREE_STORAGE_BYTES = 512 * 1024;
const MEDIA_CONCURRENCY = 4;

export type OfflineDownloadAbortReason = 'pause' | 'cancel';

export class DownloadPausedError extends Error {
  readonly reason: OfflineDownloadAbortReason = 'pause';
  readonly checkpoint?: OfflineDownloadCheckpoint;

  constructor(checkpoint?: OfflineDownloadCheckpoint, message = t('下载已暂停，可随时继续')) {
    super(message);
    this.name = 'DownloadPausedError';
    this.checkpoint = checkpoint;
  }
}

export class DownloadCancelledError extends Error {
  readonly reason: OfflineDownloadAbortReason = 'cancel';

  constructor(message = t('这次下载已取消')) {
    super(message);
    this.name = 'DownloadCancelledError';
  }
}

export class DownloadQuotaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QuotaExceededError';
  }
}

export class CheckpointPersistError extends Error {
  readonly reason: CheckpointStorageFailureReason;
  readonly cause?: unknown;

  constructor(reason: CheckpointStorageFailureReason, message: string, cause?: unknown) {
    super(message);
    this.name = 'CheckpointPersistError';
    this.reason = reason;
    this.cause = cause;
  }
}

export function isCheckpointPersistError(error: unknown): error is CheckpointPersistError {
  return error instanceof CheckpointPersistError || (
    typeof error === 'object' && error !== null &&
    'name' in error && error.name === 'CheckpointPersistError'
  );
}

export function isDownloadPausedError(error: unknown): error is DownloadPausedError {
  return error instanceof DownloadPausedError || (
    typeof error === 'object' && error !== null && (
      ('name' in error && error.name === 'DownloadPausedError') ||
      ('reason' in error && error.reason === 'pause')
    )
  );
}

export function isDownloadCancelledError(error: unknown): error is DownloadCancelledError {
  return error instanceof DownloadCancelledError || (
    typeof error === 'object' && error !== null && (
      ('name' in error && error.name === 'DownloadCancelledError') ||
      ('reason' in error && error.reason === 'cancel')
    )
  );
}

export function isQuotaExceededError(error: unknown): boolean {
  if (error instanceof DownloadQuotaError) return true;
  if (isCheckpointPersistError(error) && error.reason === 'quota') return true;
  if (typeof error !== 'object' || error === null) return false;
  const name = 'name' in error ? String(error.name) : '';
  const code = 'code' in error ? Number(error.code) : 0;
  return name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    code === 22 || code === 1014;
}

function isPauseReason(reason: unknown): boolean {
  return reason === 'pause' || isDownloadPausedError(reason);
}

function pausePersistMessage(reason: CheckpointStorageFailureReason, keptPrevious: boolean): string {
  if (reason === 'quota') {
    return keptPrevious
      ? t('本机存储空间不足，无法更新暂停进度，已保留之前进度，请清理空间后重试')
      : t('本机存储空间不足，无法保存暂停进度，请清理空间后重新保存');
  }
  if (reason === 'security') {
    return t('浏览器存储权限受限，无法保存暂停进度，请检查存储权限后重试');
  }
  return t('无法保存暂停进度，请清理空间或检查浏览器存储后重试');
}

function failurePersistMessage(reason: CheckpointStorageFailureReason, hasOldCopy: boolean): string {
  if (reason === 'quota') {
    return hasOldCopy
      ? t('本机存储空间不足，下载中断且无法保存断点进度，已保留旧副本，请清理空间后重试')
      : t('本机存储空间不足，下载中断且无法保存断点进度，请清理空间后重试');
  }
  if (reason === 'security') {
    return hasOldCopy
      ? t('浏览器存储权限受限，无法保存断点进度，已保留旧副本，请检查存储权限后重试')
      : t('浏览器存储权限受限，无法保存断点进度，请检查存储权限后重试');
  }
  return hasOldCopy
    ? t('下载中断且无法保存断点进度，已保留旧副本，请清理空间或检查存储后重试')
    : t('下载中断且无法保存断点进度，请清理空间或检查存储后重试');
}

function normalizeCacheKeyPath(rawUrl: string): string {
  const url = new URL(rawUrl, location.origin);
  return url.pathname + url.search;
}

export function formatOfflineDownloadError(error: unknown): string {
  if (error instanceof CheckpointPersistError) return error.message;
  if (error instanceof DownloadQuotaError) return error.message;
  if (isQuotaExceededError(error)) return t('本机存储空间不足，请移除一些离线副本后重试');
  if (error instanceof DOMException) {
    if (error.name === 'SecurityError') return t('浏览器不允许保存离线内容，请检查存储权限');
    if (error.name === 'TimeoutError') return t('下载超时，请检查网络并刷新页面后重试');
  }
  if (error instanceof TypeError) return t('下载中断，请检查网络和浏览器存储权限后重试');
  return error instanceof Error && error.message ? error.message : t('保存失败，请重试');
}

export function isCheckpointCompatible(
  checkpoint: OfflineDownloadCheckpoint,
  manifest: BookManifest,
  range?: { first: number; last: number },
): boolean {
  const paged = manifest.mode === 'paged';
  if (
    checkpoint.id !== manifest.book_id ||
    checkpoint.hash !== manifest.content_hash ||
    checkpoint.count !== manifest.sections.length ||
    checkpoint.paged !== paged ||
    checkpoint.format !== manifest.format
  ) {
    return false;
  }
  if (range && (checkpoint.first !== range.first || checkpoint.last !== range.last)) {
    return false;
  }
  return true;
}

export function currentManifest(id: string, signal: AbortSignal) {
  return fetchApi<BookManifest>(`/api/books/${encodeURIComponent(id)}/manifest`, {
    signal, cache: 'no-cache',
  });
}

async function prepareReader(signal: AbortSignal) {
  if (!navigator.serviceWorker || !window.caches) {
    throw new Error(t('离线阅读需要支持本机存储的浏览器，请通过 HTTPS 或 localhost 打开'));
  }
  const worker = navigator.serviceWorker.controller;
  if (!worker) throw new Error(t('离线服务尚未启用，请在正式版刷新页面后重试'));
  const channel = new MessageChannel();
  const preparation = AbortSignal.any([signal, AbortSignal.timeout(90_000)]);
  try {
    await new Promise<void>((resolve, reject) => {
      preparation.throwIfAborted();
      preparation.addEventListener('abort', () => reject(preparation.reason), { once: true });
      channel.port1.onmessage = ({ data }) => {
        if (data === true) resolve();
        else reject(new Error(t('无法完整保存阅读器，请检查网络和可用空间')));
      };
      worker.postMessage('prepare-offline-reader', [channel.port2]);
    });
  } finally {
    channel.port1.close();
  }
}

async function checkStorageQuota(hasCheckpoint: boolean) {
  if (!navigator.storage?.estimate) return;
  try {
    const estimate = await navigator.storage.estimate();
    const quota = estimate?.quota;
    const usage = estimate?.usage ?? 0;
    if (typeof quota === 'number' && Number.isFinite(quota) && quota > 0) {
      const remaining = quota - (typeof usage === 'number' && Number.isFinite(usage) ? usage : 0);
      if (remaining < MIN_FREE_STORAGE_BYTES) {
        throw new DownloadQuotaError(
          hasCheckpoint
            ? t('本机存储空间不足，请清理空间后继续下载或放弃已缓存进度')
            : t('本机可用存储空间不足，请清理空间或移除部分离线副本后重试'),
        );
      }
    }
  } catch (error) {
    if (isQuotaExceededError(error)) throw error;
    // Storage estimation is best-effort and may fail in restricted contexts.
  }
}

// Parse in inert template content. Only rewrite attributes and CSS from the server's
// book resource namespace. Literal text and links in the reading flow stay untouched.
export function localizeSection(
  section: RenderedSection, id: string, token: string, resources: Set<string>,
): RenderedSection {
  const prefix = `/api/books/${encodeURIComponent(id)}/resources/`;
  if (!section.html.includes(prefix) && !section.css?.includes(prefix)) return section;
  function local(value: string) {
    if (!value.startsWith(prefix)) return value;
    const url = new URL(value, location.origin);
    if (!url.pathname.startsWith(prefix)) return value;
    const path = url.pathname + url.search;
    resources.add(path);
    return copyPath(token, 'media' + path) + url.hash;
  }
  const css = (value: string) => value.replace(
    /url\(\s*(['"]?)([^'"\s)]+)\1\s*\)/gi,
    (match, quote, src) => src.startsWith(prefix) ? `url(${quote}${local(src)}${quote})` : match,
  );
  const template = document.createElement('template');
  template.innerHTML = section.html;
  for (const element of template.content.querySelectorAll('[src],[srcset],[href],[*|href],[style]')) {
    for (const attr of Array.from(element.attributes)) {
      if (attr.localName === 'src' || attr.localName === 'href') attr.value = local(attr.value);
      if (attr.localName === 'style') attr.value = css(attr.value);
      if (attr.localName === 'srcset') {
        attr.value = attr.value.replace(/[^,\s]+/g, local);
      }
    }
  }
  for (const style of template.content.querySelectorAll('style')) {
    style.textContent = css(style.textContent ?? '');
  }
  return { ...section, html: template.innerHTML, css: css(section.css ?? '') };
}

function extractLocalizedMediaPaths(section: RenderedSection, token: string): Set<string> {
  const paths = new Set<string>();
  const base = copyPath(token, '');
  const mediaPrefix = copyPath(token, 'media/');
  if (!section.html.includes(mediaPrefix) && !section.css?.includes(mediaPrefix)) {
    return paths;
  }
  function collect(value: string) {
    if (!value.startsWith(mediaPrefix)) return;
    const hashIndex = value.indexOf('#');
    const clean = hashIndex >= 0 ? value.slice(0, hashIndex) : value;
    paths.add(clean.slice(base.length));
  }
  function collectCss(value: string) {
    value.replace(/url\(\s*(['"]?)([^'"\s)]+)\1\s*\)/gi, (_, _quote, src: string) => {
      collect(src);
      return '';
    });
  }
  const template = document.createElement('template');
  template.innerHTML = section.html;
  for (const element of template.content.querySelectorAll('[src],[srcset],[href],[*|href],[style]')) {
    for (const attr of Array.from(element.attributes)) {
      if (attr.localName === 'src' || attr.localName === 'href') collect(attr.value);
      if (attr.localName === 'style') collectCss(attr.value);
      if (attr.localName === 'srcset') {
        for (const part of attr.value.match(/[^,\s]+/g) ?? []) {
          collect(part);
        }
      }
    }
  }
  for (const style of template.content.querySelectorAll('style')) {
    collectCss(style.textContent ?? '');
  }
  if (section.css) collectCss(section.css);
  return paths;
}

async function responseSize(response: Response): Promise<number> {
  const header = response.headers.get('Content-Length');
  if (header !== null) {
    const parsed = Number(header);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  try {
    return (await response.clone().arrayBuffer()).byteLength;
  } catch {
    return 0;
  }
}

function createConcurrencyPool(limit: number) {
  let activeCount = 0;
  const queue: Array<() => void> = [];
  return async function run<T>(task: () => Promise<T>): Promise<T> {
    if (activeCount >= limit) {
      await new Promise<void>(resolve => queue.push(resolve));
    }
    activeCount++;
    try {
      return await task();
    } finally {
      activeCount--;
      const next = queue.shift();
      if (next) next();
    }
  };
}

export interface DownloadOptions {
  manifest: BookManifest;
  first: number;
  last: number;
  signal: AbortSignal;
  pauseSignal?: AbortSignal;
  resume?: boolean;
  onProgress: (completed: number, bytes: number) => void;
}

export async function discardDownloadCheckpoint(id: string): Promise<void> {
  const clear = () => clearDownloadCheckpoint(id, true);
  if (!navigator.locks) {
    await clear();
    return;
  }
  await navigator.locks.request(`z-reader-download:${id}`, { ifAvailable: true }, lock => {
    if (!lock) throw new Error(t('另一个标签页正在保存这本书'));
    return clear();
  });
}

export async function downloadBook(options: DownloadOptions) {
  const id = options.manifest.book_id;
  if (!navigator.locks) return saveBook(options);
  return navigator.locks.request(`z-reader-download:${id}`, { ifAvailable: true }, lock => {
    if (!lock) throw new Error(t('另一个标签页正在保存这本书'));
    return saveBook(options);
  });
}

async function saveBook({
  manifest, first, last, signal, pauseSignal, resume, onProgress,
}: DownloadOptions) {
  const id = manifest.book_id;
  const count = manifest.sections.length;
  if (!Number.isInteger(first) || !Number.isInteger(last) || first < 0 || last < first || last >= count) {
    throw new Error(t('请选择有效的保存范围'));
  }
  const generation = getAccessGeneration();
  const authController = new AbortController();
  const workController = new AbortController();
  let authInvalidated = false;
  const signals: AbortSignal[] = [authController.signal, workController.signal, signal];
  if (pauseSignal) signals.push(pauseSignal);
  const cancel = AbortSignal.any(signals);
  const unsubscribe = subscribeAccessGeneration(() => {
    authInvalidated = true;
    authController.abort();
  });
  const isPauseTriggered = (error?: unknown) => Boolean(
    pauseSignal?.aborted ||
    isDownloadPausedError(error) ||
    (signal.aborted && isPauseReason(signal.reason)),
  );
  const isCancelTriggered = (error?: unknown) => Boolean(
    !isPauseTriggered(error) && (
      isDownloadCancelledError(error) ||
      signal.aborted
    ),
  );
  const isAuthTriggered = (error?: unknown) => Boolean(
    authInvalidated ||
    getAccessGeneration() !== generation ||
    (error instanceof ApiError && error.status === 401),
  );

  const paged = manifest.mode === 'paged';
  const existing = getDownloadCheckpoint(id);
  const canResume = Boolean(
    existing && resume !== false && isCheckpointCompatible(existing, manifest, { first, last }),
  );
  const resumedCheckpoint = canResume ? existing : undefined;

  let bytes = 0;
  let token = '';
  let active: (() => boolean) | undefined;
  let published = false;
  let preserveStaging = false;
  let bookUpdatedDuringDownload = false;
  let stagingEvictedUnresumable = false;
  let manifestWritten = false;
  let checkpointWriteFailure: Extract<SaveCheckpointResult, { ok: false }> | undefined;
  const completedSet = new Set<number>();
  const savedMedia = new Set<string>();
  const requiredMediaPaths = new Set<string>();
  const requiredMediaBySection = new Map<number, Set<string>>();

  function recordSectionMedia(index: number, mediaRelPaths: Iterable<string>) {
    const sectionSet = new Set<string>();
    for (const relPath of mediaRelPaths) {
      if (!relPath) continue;
      sectionSet.add(relPath);
      requiredMediaPaths.add(relPath);
    }
    requiredMediaBySection.set(index, sectionSet);
  }

  function persistProgressCheckpoint(checkpoint: OfflineDownloadCheckpoint) {
    const result = saveDownloadCheckpoint(checkpoint);
    checkpointWriteFailure = result.ok ? undefined : result;
    return result;
  }

  function buildCheckpoint(
    status: OfflineDownloadCheckpoint['status'],
    errorMessage?: string,
  ): OfflineDownloadCheckpoint {
    return {
      id,
      token,
      title: manifest.title,
      author: manifest.author,
      format: manifest.format,
      ...(manifest.content_hash !== undefined ? { hash: manifest.content_hash } : {}),
      paged,
      first,
      last,
      count,
      completedIndexes: [...completedSet].sort((a, b) => a - b),
      savedMedia: [...savedMedia].sort(),
      bytes,
      status,
      updatedAt: Date.now(),
      ...(errorMessage ? { error: errorMessage } : {}),
    };
  }

  try {
    // Request persistent storage best-effort so mobile browsers do not silently
    // evict downloaded books under disk pressure.
    void navigator.storage?.persist?.().catch(() => {});
    cancel.throwIfAborted();
    assertCurrentAccess(generation);
    await checkStorageQuota(Boolean(resumedCheckpoint));
    await prepareReader(cancel);
    cancel.throwIfAborted();
    assertCurrentAccess(generation);

    if (existing && !resumedCheckpoint) {
      await clearDownloadCheckpoint(id, true);
    }
    token = resumedCheckpoint ? resumedCheckpoint.token : crypto.randomUUID();
    active = stageCopy(id, token);
    const cache = await caches.open(cacheName(token));
    const check = () => {
      if (isAuthTriggered()) assertCurrentAccess(generation);
      cancel.throwIfAborted();
      if (!active?.()) throw new DownloadCancelledError();
    };
    async function put(path: string, body: Blob | string, size?: number, contentType?: string) {
      check();
      const byteSize = size ?? (typeof body === 'string' ? new TextEncoder().encode(body).byteLength : body.size);
      const type = contentType ?? (typeof body === 'string' ? '' : body.type);
      const headers: Record<string, string> = {
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        'Content-Length': String(byteSize),
      };
      if (type) headers['Content-Type'] = type;
      try {
        await cache.put(copyPath(token, path), new Response(body, { headers }));
      } catch (error) {
        if (isQuotaExceededError(error)) {
          throw new DownloadQuotaError(
            manifestWritten || completedSet.size > 0
              ? t('本机存储空间不足，请清理空间后继续下载或放弃已缓存进度')
              : t('本机可用存储空间不足，请清理空间或移除部分离线副本后重试'),
          );
        }
        throw error;
      }
      bytes += byteSize;
    }
    function json(path: string, value: unknown) {
      const payload = JSON.stringify(value);
      return put(path, payload, new TextEncoder().encode(payload).byteLength, 'application/json');
    }
    async function media(url: string, path: string) {
      check();
      const response = await requestApi(url, {
        redirect: 'error', signal: AbortSignal.any([cancel, AbortSignal.timeout(60_000)]),
      }, null);
      check();
      if (response.status !== 200 || response.headers.get('Content-Type')?.startsWith('text/html')) {
        throw new Error(t('部分图片或字体无法下载，请联网后重试'));
      }
      await put(path, await response.blob());
    }

    if (resumedCheckpoint) {
      let cacheValid = true;
      const manifestHit = await cache.match(copyPath(token, 'manifest'));
      if (manifestHit) {
        try {
          const cachedManifest = await manifestHit.clone().json() as Partial<BookManifest>;
          if (
            cachedManifest.book_id === id &&
            cachedManifest.content_hash === manifest.content_hash &&
            Array.isArray(cachedManifest.sections) &&
            cachedManifest.sections.length === count
          ) {
            bytes += await responseSize(manifestHit);
            manifestWritten = true;
          } else {
            cacheValid = false;
          }
        } catch {
          cacheValid = false;
        }
      }
      if (cacheValid) {
        const verifiedMediaSizes = new Map<string, number>();
        const missingMedia = new Set<string>();
        const verifyMedia = async (relPath: string): Promise<boolean> => {
          check();
          if (verifiedMediaSizes.has(relPath)) return true;
          if (missingMedia.has(relPath)) return false;
          const hit = await cache.match(copyPath(token, relPath));
          if (!hit) {
            missingMedia.add(relPath);
            return false;
          }
          verifiedMediaSizes.set(relPath, await responseSize(hit));
          return true;
        };

        for (const relPath of resumedCheckpoint.savedMedia) {
          await verifyMedia(relPath);
        }

        for (const idx of resumedCheckpoint.completedIndexes) {
          check();
          if (!Number.isInteger(idx) || idx < first || idx > last) continue;
          if (paged) {
            const imgOk = await verifyMedia(`media/pages/${idx}`);
            if (!imgOk) continue;
            if (manifest.format !== 'cbz') {
              const textHit = await cache.match(copyPath(token, `pages/${idx}`));
              if (!textHit) continue;
              try {
                await textHit.clone().json();
              } catch {
                continue;
              }
              bytes += await responseSize(textHit);
            }
            completedSet.add(idx);
            recordSectionMedia(idx, [`media/pages/${idx}`]);
          } else {
            const secHit = await cache.match(copyPath(token, `sections/${idx}`));
            if (!secHit) continue;
            let secData: RenderedSection;
            try {
              secData = await secHit.clone().json() as RenderedSection;
            } catch {
              continue;
            }
            const refs = extractLocalizedMediaPaths(secData, token);
            let allMediaPresent = true;
            for (const ref of refs) {
              if (!(await verifyMedia(ref))) allMediaPresent = false;
            }
            if (!allMediaPresent) continue;
            completedSet.add(idx);
            recordSectionMedia(idx, refs);
            bytes += await responseSize(secHit);
          }
        }

        for (const [relPath, size] of verifiedMediaSizes) {
          savedMedia.add(relPath);
          bytes += size;
        }
      }
    }

    if (!manifestWritten) {
      await json('manifest', manifest);
      manifestWritten = true;
    }
    persistProgressCheckpoint(buildCheckpoint('downloading'));
    if (completedSet.size > 0) {
      onProgress(completedSet.size, bytes);
    }

    const pendingIndexes: number[] = [];
    for (let idx = first; idx <= last; idx++) {
      if (!completedSet.has(idx)) pendingIndexes.push(idx);
    }

    const runInMediaPool = createConcurrencyPool(MEDIA_CONCURRENCY);
    const inFlightMedia = new Map<string, Promise<void>>();
    function ensureMedia(url: string, cacheRelPath: string): Promise<void> {
      if (savedMedia.has(cacheRelPath)) return Promise.resolve();
      const inflight = inFlightMedia.get(cacheRelPath);
      if (inflight) return inflight;
      const task = runInMediaPool(async () => {
        if (savedMedia.has(cacheRelPath)) return;
        await media(url, cacheRelPath);
        savedMedia.add(cacheRelPath);
      }).finally(() => {
        if (inFlightMedia.get(cacheRelPath) === task) inFlightMedia.delete(cacheRelPath);
      });
      inFlightMedia.set(cacheRelPath, task);
      return task;
    }

    let cursor = 0;
    let workerError: unknown;
    let hasWorkerError = false;
    async function saveSections() {
      try {
        while (!hasWorkerError && cursor < pendingIndexes.length) {
          check();
          const index = pendingIndexes[cursor++];
          if (paged) {
            const tasks: Promise<void>[] = [
              ensureMedia(api.getBookPageImageUrl(id, index, manifest.format), `media/pages/${index}`),
            ];
            if (manifest.format !== 'cbz') {
              let hasValidCachedText = false;
              if (resumedCheckpoint) {
                const cachedText = await cache.match(copyPath(token, `pages/${index}`));
                if (cachedText) {
                  try {
                    await cachedText.clone().json();
                    bytes += await responseSize(cachedText);
                    hasValidCachedText = true;
                  } catch {
                    hasValidCachedText = false;
                  }
                }
              }
              if (!hasValidCachedText) {
                tasks.push(
                  api.getBookPDFPageText(id, index, cancel, manifest.content_hash)
                    .then(text => json(`pages/${index}`, text)),
                );
              }
            }
            await Promise.all(tasks);
            recordSectionMedia(index, [`media/pages/${index}`]);
          } else {
            const section = await api.getBookSection(id, index, cancel, manifest.content_hash);
            const resources = new Set<string>();
            const localized = localizeSection(section, id, token, resources);
            const mediaRelPaths = [...resources].map(path => 'media' + path);
            const mediaTasks = [...resources].map(path => ensureMedia(path, 'media' + path));
            if (mediaTasks.length > 0) await Promise.all(mediaTasks);
            await json(`sections/${index}`, localized);
            recordSectionMedia(index, mediaRelPaths);
          }
          if (isAuthTriggered()) assertCurrentAccess(generation);
          if (!active?.()) throw new DownloadCancelledError();
          completedSet.add(index);
          persistProgressCheckpoint(buildCheckpoint('downloading'));
          onProgress(completedSet.size, bytes);
          check();
        }
      } catch (error) {
        if (!hasWorkerError) {
          hasWorkerError = true;
          workerError = error;
        }
        if (
          isQuotaExceededError(error) ||
          isAuthTriggered(error) ||
          isPauseTriggered(error) ||
          isCancelTriggered(error) ||
          !active?.()
        ) {
          workController.abort();
        }
      }
    }
    // Limit both render concurrency and the number of uncommitted blobs.
    const sectionWorkers = Math.min(paged ? 2 : 3, pendingIndexes.length);
    if (sectionWorkers > 0) {
      await Promise.allSettled(Array.from({ length: sectionWorkers }, () => saveSections()));
    }
    if (hasWorkerError) throw workerError;

    check();
    const [latest, progress] = await Promise.all([
      currentManifest(id, cancel),
      api.getProgress(id, cancel),
    ]);
    check();
    if (latest.content_hash !== manifest.content_hash || latest.sections.length !== count) {
      bookUpdatedDuringDownload = true;
      throw new Error(t('下载期间原书已更新，请重新保存'));
    }

    // Low-cost integrity re-check before atomic publish: verify staging cache still
    // holds manifest, all target sections/pages and required media via a single keys() scan.
    const stageCacheName = cacheName(token);
    const cacheExists = typeof caches.has === 'function'
      ? await caches.has(stageCacheName)
      : true;
    const presentKeys = new Set<string>();
    if (cacheExists) {
      const entries = await cache.keys();
      for (const req of entries) {
        presentKeys.add(normalizeCacheKeyPath(req.url));
      }
    }
    check();

    const hasCachedEntry = (relPath: string) =>
      presentKeys.has(normalizeCacheKeyPath(copyPath(token, relPath)));

    const manifestPresent = cacheExists && hasCachedEntry('manifest');
    const missingRequiredMedia = new Set<string>();
    for (const mediaPath of requiredMediaPaths) {
      if (!hasCachedEntry(mediaPath)) {
        missingRequiredMedia.add(mediaPath);
        savedMedia.delete(mediaPath);
      }
    }
    for (const mediaPath of [...savedMedia]) {
      if (!hasCachedEntry(mediaPath)) {
        savedMedia.delete(mediaPath);
      }
    }

    const missingSections = new Set<number>();
    for (let idx = first; idx <= last; idx++) {
      let sectionComplete = true;
      if (paged) {
        if (!hasCachedEntry(`media/pages/${idx}`)) sectionComplete = false;
        if (manifest.format !== 'cbz' && !hasCachedEntry(`pages/${idx}`)) {
          sectionComplete = false;
        }
      } else if (!hasCachedEntry(`sections/${idx}`)) {
        sectionComplete = false;
      }
      if (sectionComplete) {
        const sectionMedia = requiredMediaBySection.get(idx);
        if (sectionMedia) {
          for (const mediaPath of sectionMedia) {
            if (!hasCachedEntry(mediaPath)) {
              sectionComplete = false;
              break;
            }
          }
        }
      }
      if (!sectionComplete) {
        missingSections.add(idx);
        completedSet.delete(idx);
      }
    }

    const hasExistingCopy = Boolean(getOfflineBook(id));
    if (!cacheExists || !manifestPresent) {
      stagingEvictedUnresumable = true;
      manifestWritten = false;
      throw new Error(
        hasExistingCopy
          ? t('暂存离线内容已被浏览器清理，已保留旧副本，请重新保存')
          : t('暂存离线内容已被浏览器清理，请重新保存'),
      );
    }
    if (missingSections.size > 0 || missingRequiredMedia.size > 0) {
      throw new Error(
        hasExistingCopy
          ? t('部分暂存离线内容已被浏览器清理，已保留旧副本，可继续下载补全缺失项')
          : t('部分暂存离线内容已被浏览器清理，可继续下载补全缺失项'),
      );
    }

    const book: OfflineBook = {
      id, token, first, last, count, bytes, paged, savedAt: Date.now(),
      title: manifest.title, author: manifest.author, hash: manifest.content_hash,
      format: manifest.format,
    };
    if (progress?.cfi) {
      const { cfi, percentage, updated_at } = progress;
      book.progress = { cfi, percentage, updated_at };
    }
    publishCopy(book);
    published = true;
    return book;
  } catch (error) {
    if (isAuthTriggered(error)) {
      preserveStaging = false;
      const targetToken = token || resumedCheckpoint?.token;
      await clearDownloadCheckpointForGeneration(id, generation, targetToken);
      token = '';
      if (error instanceof ApiError && error.status === 401) throw error;
      throw new ApiError(t('登录状态已变更，请重新打开书籍'), 401);
    }

    if (bookUpdatedDuringDownload || stagingEvictedUnresumable) {
      preserveStaging = false;
      await clearDownloadCheckpoint(id, false);
      throw error;
    }

    if (active && !active()) {
      preserveStaging = false;
      if (getDownloadCheckpoint(id)?.token === token) {
        await clearDownloadCheckpoint(id, false);
      }
      throw new DownloadCancelledError();
    }

    if (isPauseTriggered(error)) {
      if (token && manifestWritten) {
        const cp = buildCheckpoint('paused');
        const saveRes = saveDownloadCheckpoint(cp);
        if (saveRes.ok) {
          checkpointWriteFailure = undefined;
          preserveStaging = true;
          throw new DownloadPausedError(saveRes.checkpoint);
        }
        checkpointWriteFailure = saveRes;
        const hasPersisted = getDownloadCheckpoint(id)?.token === token;
        preserveStaging = hasPersisted;
        throw new CheckpointPersistError(
          saveRes.reason,
          pausePersistMessage(saveRes.reason, hasPersisted),
          saveRes.error,
        );
      }
      if (resumedCheckpoint) {
        const cp: OfflineDownloadCheckpoint = {
          ...resumedCheckpoint,
          status: 'paused',
          updatedAt: Date.now(),
        };
        delete cp.error;
        const saveRes = saveDownloadCheckpoint(cp);
        if (saveRes.ok) {
          checkpointWriteFailure = undefined;
          preserveStaging = true;
          throw new DownloadPausedError(saveRes.checkpoint);
        }
        checkpointWriteFailure = saveRes;
        const hasPersisted = getDownloadCheckpoint(id)?.token === resumedCheckpoint.token;
        preserveStaging = hasPersisted;
        throw new CheckpointPersistError(
          saveRes.reason,
          pausePersistMessage(saveRes.reason, hasPersisted),
          saveRes.error,
        );
      }
      throw new DownloadPausedError();
    }

    if (isCancelTriggered(error)) {
      preserveStaging = false;
      if (token || resumedCheckpoint) {
        await clearDownloadCheckpoint(id, !token && Boolean(resumedCheckpoint));
      }
      throw new DownloadCancelledError();
    }

    const readableError = formatOfflineDownloadError(error);
    if (token && manifestWritten) {
      const saveRes = saveDownloadCheckpoint(buildCheckpoint('failed', readableError));
      if (saveRes.ok) {
        checkpointWriteFailure = undefined;
        preserveStaging = true;
      } else {
        checkpointWriteFailure = saveRes;
        preserveStaging = getDownloadCheckpoint(id)?.token === token;
      }
    } else if (resumedCheckpoint) {
      const saveRes = saveDownloadCheckpoint({
        ...resumedCheckpoint,
        status: 'failed',
        updatedAt: Date.now(),
        error: readableError,
      });
      if (saveRes.ok) {
        checkpointWriteFailure = undefined;
        preserveStaging = true;
      } else {
        checkpointWriteFailure = saveRes;
        preserveStaging = getDownloadCheckpoint(id)?.token === resumedCheckpoint.token;
      }
    }
    if (checkpointWriteFailure) {
      throw new CheckpointPersistError(
        checkpointWriteFailure.reason,
        failurePersistMessage(checkpointWriteFailure.reason, Boolean(getOfflineBook(id))),
        error,
      );
    }
    throw error;
  } finally {
    workController.abort();
    authController.abort();
    unsubscribe();
    if (token) {
      releaseStage(id, token);
      if (!published && !preserveStaging) await discardCopy(token);
    }
  }
}
