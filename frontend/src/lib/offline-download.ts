import { api } from '@/lib/api';
import { assertCurrentAccess, fetchApi, requestApi } from '@/lib/auth-api';
import { getAccessGeneration, subscribeAccessGeneration } from '@/lib/library-access';
import {
  cacheName, copyPath, discardCopy, publishCopy, releaseStage, stageCopy,
} from '@/lib/offline-books';
import { t } from '@/locales';
import type { OfflineBook } from '@/lib/offline-books';
import type { BookManifest, RenderedSection } from '@/lib/types';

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

interface DownloadOptions {
  manifest: BookManifest;
  first: number;
  last: number;
  signal: AbortSignal;
  onProgress: (completed: number, bytes: number) => void;
}

export async function downloadBook(options: DownloadOptions) {
  const id = options.manifest.book_id;
  if (!navigator.locks) return saveBook(options);
  return navigator.locks.request(`z-reader-download:${id}`, { ifAvailable: true }, lock => {
    if (!lock) throw new Error(t('另一个标签页正在保存这本书'));
    return saveBook(options);
  });
}

async function saveBook({ manifest, first, last, signal, onProgress }: DownloadOptions) {
  const id = manifest.book_id;
  const count = manifest.sections.length;
  if (!Number.isInteger(first) || !Number.isInteger(last) || first < 0 || last < first || last >= count) {
    throw new Error(t('请选择有效的保存范围'));
  }
  const generation = getAccessGeneration();
  const controller = new AbortController();
  const cancel = AbortSignal.any([controller.signal, signal]);
  const unsubscribe = subscribeAccessGeneration(() => controller.abort());
  const paged = manifest.mode === 'paged';
  let bytes = 0;
  let completed = 0;
  let token = '';
  let published = false;
  try {
    // Request persistent storage best-effort so mobile browsers do not silently
    // evict downloaded books under disk pressure.
    void navigator.storage?.persist?.().catch(() => {});
    await prepareReader(cancel);
    cancel.throwIfAborted();
    assertCurrentAccess(generation);
    token = crypto.randomUUID();
    const active = stageCopy(id, token);
    const cache = await caches.open(cacheName(token));
    const check = () => {
      cancel.throwIfAborted();
      assertCurrentAccess(generation);
      if (!active()) throw new Error(t('这次下载已取消'));
    };
    async function put(path: string, blob: Blob) {
      check();
      await cache.put(copyPath(token, path), new Response(blob, {
        headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox" },
      }));
      bytes += blob.size;
    }
    function json(path: string, value: unknown) {
      return put(path, new Blob([JSON.stringify(value)], { type: 'application/json' }));
    }
    async function media(url: string, path: string) {
      check();
      const response = await requestApi(url, {
        redirect: 'error', signal: AbortSignal.any([cancel, AbortSignal.timeout(60_000)]),
      }, null);
      if (response.status !== 200 || response.headers.get('Content-Type')?.startsWith('text/html')) {
        throw new Error(t('部分图片或字体无法下载，请联网后重试'));
      }
      await put(path, await response.blob());
    }
    await json('manifest', manifest);
    const seen = new Set<string>();
    const MEDIA_CONCURRENCY = 4;
    let next = first;
    async function saveSections() {
      while (next <= last) {
        check();
        const index = next++;
        if (paged) {
          const tasks: Promise<void>[] = [
            media(api.getBookPageImageUrl(id, index, manifest.format), `media/pages/${index}`),
          ];
          if (manifest.format !== 'cbz') {
            tasks.push(
              api.getBookPDFPageText(id, index, cancel).then(text => json(`pages/${index}`, text)),
            );
          }
          await Promise.all(tasks);
        } else {
          const section = await api.getBookSection(id, index, cancel);
          const resources = new Set<string>();
          await json(`sections/${index}`, localizeSection(section, id, token, resources));
          const pendingMedia: string[] = [];
          for (const path of resources) {
            if (seen.has(path)) continue;
            seen.add(path);
            pendingMedia.push(path);
          }
          if (pendingMedia.length > 0) {
            let mediaCursor = 0;
            const mediaWorkers = Math.min(MEDIA_CONCURRENCY, pendingMedia.length);
            await Promise.all(Array.from({ length: mediaWorkers }, async () => {
              while (mediaCursor < pendingMedia.length) {
                const path = pendingMedia[mediaCursor++];
                await media(path, 'media' + path);
              }
            }));
          }
        }
        onProgress(++completed, bytes);
      }
    }
    // Limit both render concurrency and the number of uncommitted blobs.
    const sectionWorkers = paged ? 2 : 3;
    await Promise.all(Array.from({ length: sectionWorkers }, () => saveSections()));
    check();
    const [latest, progress] = await Promise.all([
      currentManifest(id, cancel), api.getProgress(id, cancel),
    ]);
    check();
    if (latest.content_hash !== manifest.content_hash || latest.sections.length !== count) {
      throw new Error(t('下载期间原书已更新，请重新保存'));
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
  } finally {
    controller.abort();
    unsubscribe();
    if (token) {
      releaseStage(id, token);
      if (!published) await discardCopy(token);
    }
  }
}
