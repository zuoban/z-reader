import { expect, test, type BrowserContext, type CDPSession, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { zipFixture } from './archive';

import { test as libraryTest, uploadBook } from './library';
import type { ReaderViewHandle } from '../../src/lib/types';

const budgets = JSON.parse(readFileSync('performance-budget.json', 'utf8')).production;
const sessions = new Map<Page, CDPSession>();

test.afterEach(async ({ page }) => {
  const cdp = sessions.get(page);
  if (!cdp) return;
  // Restore bandwidth before Playwright collects failure traces and closes the page.
  await cdp.send('Network.emulateNetworkConditions', {
    offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1,
  });
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  await cdp.detach();
  sessions.delete(page);
});

type Measurements = {
  lcp: number; cls: number; longestTask: number; firstAudio: number;
  interaction: number;
  slowestEvent?: { name: string; inputMs: number; handlerMs: number; paintWaitMs: number };
  workers: string[];
};
async function observe(page: Page) {
  await page.addInitScript(() => {
    const metrics: Measurements = { lcp: 0, cls: 0, longestTask: 0,
      firstAudio: 0, interaction: 0, workers: [] };
    Object.assign(window, { perfMetrics: metrics });
    for (const type of ['largest-contentful-paint', 'layout-shift', 'longtask']) {
      new PerformanceObserver(list => {
        for (const entry of list.getEntries()) {
          const shift = entry as PerformanceEntry & { hadRecentInput: boolean; value: number };
          if (type === 'largest-contentful-paint') metrics.lcp = entry.startTime;
          if (type === 'longtask') metrics.longestTask = Math.max(metrics.longestTask, entry.duration);
          if (type === 'layout-shift' && !shift.hadRecentInput) metrics.cls += shift.value;
        }
      }).observe({ type, buffered: true });
    }
    new PerformanceObserver(list => {
      for (const entry of list.getEntries()) {
        const event = entry as PerformanceEventTiming & { interactionId?: number };
        if (!event.interactionId || event.duration <= metrics.interaction) continue;
        metrics.interaction = event.duration;
        metrics.slowestEvent = {
          name: event.name,
          inputMs: event.processingStart - event.startTime,
          handlerMs: event.processingEnd - event.processingStart,
          paintWaitMs: Math.max(0, event.startTime + event.duration - event.processingEnd),
        };
      }
    }).observe({ type: 'event', buffered: true, durationThreshold: 16 } as PerformanceObserverInit);
    const NativeWorker = window.Worker;
    window.Worker = class extends NativeWorker {
      constructor(url: string | URL, options?: WorkerOptions) {
        metrics.workers.push(String(url));
        super(url, options);
      }
    };
    const NativeAudio = window.Audio;
    window.Audio = function () {
      const audio = new NativeAudio();
      for (const event of ['play', 'loadedmetadata', 'loadeddata']) {
        audio.addEventListener(event, () => performance.mark(`tts-${event}`), { once: true });
      }
      audio.addEventListener('playing', () => {
        if (!metrics.firstAudio) metrics.firstAudio = performance.now();
      });
      return audio;
    } as unknown as typeof Audio;
  });
}
async function metrics(page: Page) {
  return page.evaluate(() => (window as unknown as { perfMetrics: Measurements }).perfMetrics);
}
// Stored padding makes transfer size reproducible; compressed chapters exercise ZIP workers.
function largeEpub(paddingBytes = 4 * 1024 * 1024, body =
  '<h1>首章正文已就绪</h1><p>这是一段用于生产性能验证的真实书籍正文。阅读器应当快速呈现这一段文字。</p>',
  repeat = 0, title = 'Performance Reader') {
  // Repeats share a library. Vary only the stored padding to avoid duplicate uploads.
  const padding = Buffer.alloc(paddingBytes, 97);
  if (repeat) padding.writeUInt32LE(repeat);
  const files: Array<[string, string | Buffer, boolean?]> = [
    ['mimetype', 'application/epub+zip'],
    ['META-INF/container.xml', '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>', true],
    ['book.opf', `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">perf-reader</dc:identifier><dc:title>${title}</dc:title><dc:language>zh-CN</dc:language></metadata><manifest><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="chapter"/></spine></package>`, true],
    ['chapter.xhtml', `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>性能章节</title></head><body>${body}</body></html>`, true],
    ['padding.bin', padding],
  ];
  return zipFixture(files);
}
function multiChapterEpub(title: string, chapters: readonly string[], repeat = 0) {
  const padding = Buffer.alloc(64 * 1024, 98);
  padding.writeUInt32LE(repeat + 1);
  const manifestItems = chapters
    .map((_, idx) => `<item id="ch${idx}" href="ch${idx}.xhtml" media-type="application/xhtml+xml"/>`)
    .join('');
  const spineItems = chapters.map((_, idx) => `<itemref idref="ch${idx}"/>`).join('');
  const files: Array<[string, string | Buffer, boolean?]> = [
    ['mimetype', 'application/epub+zip'],
    ['META-INF/container.xml', '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>', true],
    ['book.opf', `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">perf-resume-${repeat}</dc:identifier><dc:title>${title}</dc:title><dc:language>zh-CN</dc:language></metadata><manifest>${manifestItems}</manifest><spine>${spineItems}</spine></package>`, true],
    ...chapters.map<[string, string, boolean]>((body, idx) => [
      `ch${idx}.xhtml`,
      `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>第 ${idx + 1} 章</title></head><body>${body}</body></html>`,
      true,
    ]),
    ['padding.bin', padding],
  ];
  return zipFixture(files);
}
function wave() {
  const data = Buffer.alloc(44 + 48000);
  data.write('RIFF'); data.writeUInt32LE(data.length - 8, 4); data.write('WAVEfmt ', 8);
  data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22);
  data.writeUInt32LE(24000, 24); data.writeUInt32LE(48000, 28);
  data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34);
  data.write('data', 36); data.writeUInt32LE(48000, 40);
  return data;
}

test('production mobile login has bounded font transfers and long tasks', async ({ page, context }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const cdp = await context.newCDPSession(page);
  sessions.set(page, cdp);
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', {
    offline: false, latency: 40, downloadThroughput: 1_600_000 / 8,
    uploadThroughput: 750_000 / 8,
  });
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  await observe(page);
  await page.goto('/login');
  await expect(page.getByRole('heading', { name: '解锁书库' })).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  await expect.poll(async () => (await metrics(page)).lcp).toBeGreaterThan(0);
  const measured = await metrics(page);
  const fontBytes = await page.evaluate(() => performance.getEntriesByType('resource')
    .filter(entry => /\.woff2?(\?|$)/.test(entry.name))
    .reduce((sum, entry) => sum + (entry as PerformanceResourceTiming).decodedBodySize, 0));
  console.log('[production mobile]', { ...measured, fontBytes });
  expect(measured.lcp).toBeGreaterThan(0);
  expect(measured.lcp).toBeLessThan(budgets.mobileLoginLcpMs);
  expect(measured.cls).toBeLessThanOrEqual(0.1);
  expect(measured.longestTask).toBeLessThan(budgets.mobileLongestTaskMs);
  // Login currently uses system fonts, so zero font transfers is valid.
  expect(fontBytes).toBeLessThan(budgets.loginFontBytes);
});

async function uploadPerformanceBook(context: BrowserContext, file: Buffer): Promise<string> {
  return uploadBook(context.request, 'performance.epub', 'application/epub+zip', file);
}

libraryTest('real backend persists reading progress across reload without duplicate conflicts', async ({ page, context }) => {
  const bookID = await uploadPerformanceBook(context, largeEpub(0));
  const progressSaveStatuses: number[] = [];
  page.on('response', response => {
    if (new URL(response.url()).pathname === `/api/progress/${bookID}` &&
      response.request().method() === 'POST') {
      progressSaveStatuses.push(response.status());
    }
  });
  const waitForContent = () => page.waitForFunction(() => {
    const host = document.querySelector('[data-zr-reader="reflow"]');
    return Boolean(host?.shadowRoot?.textContent?.includes('首章正文已就绪'));
  });
  try {
    await page.goto(`/read/${bookID}`);
    await waitForContent();
    await page.reload();
    await waitForContent();
    await expect.poll(async () => {
      const progress = await context.request.get(`/api/progress/${bookID}`);
      return (await progress.json()).cfi;
    }).toMatch(/^zr:v1:sec=0/);
    expect(progressSaveStatuses).not.toContain(409);
  } finally {
    await page.goto('about:blank');
    await context.request.delete(`/api/books/${bookID}`);
  }
});

libraryTest('resolves repeated text anchors near the end of a 4,000-paragraph EPUB chapter', async ({
  page, context,
}) => {
  const body = Array.from({ length: 4_000 }, (_, i) =>
    `<p>第 ${i + 1} 段。<em>定位文本</em>。</p>`).join('');
  const bookID = await uploadBook(context.request, 'long-locators.epub', 'application/epub+zip',
    largeEpub(0, body));
  await page.goto(`/read/${bookID}`);
  await page.waitForFunction(() => {
    const host = document.querySelector<HTMLElement & { __zrHandle?: ReaderViewHandle }>(
      '[data-zr-reader="reflow"]',
    );
    return Boolean(host?.__zrHandle?.resolveCFI);
  });

  const readings = await page.locator('[data-zr-reader="reflow"]').evaluate((host) => {
    const handle = (host as HTMLElement & { __zrHandle: ReaderViewHandle }).__zrHandle;
    const times = [];
    let last = '';
    let resolved = 0;
    for (let run = 0; run < 6; run += 1) {
      const started = performance.now();
      resolved = 0;
      for (let index = 3_600; index < 4_000; index += 1) {
        const cfi = `zr:v1:sec=0&blk=${index}&off=9&eblk=${index}&eoff=13`;
        const range = handle.resolveCFI!(cfi).anchor(document);
        if (range) {
          resolved += 1;
          last = range.toString();
        }
      }
      if (run > 0) times.push(performance.now() - started);
    }
    return { times, resolved, last };
  });
  console.log('[chapter anchors]', readings);
  expect(readings.resolved).toBe(400);
  expect(readings.last).toBe('定位文本');
});

libraryTest('prepares the first speech sentences of a 1,000-paragraph EPUB chapter', async ({
  page, context,
}) => {
  const body = Array.from({ length: 1_000 }, (_, i) =>
    `<p>这是朗读段落 ${i + 1}。这一句也会朗读。</p>`).join('');
  const bookID = await uploadBook(context.request, 'long-speech.epub', 'application/epub+zip',
    largeEpub(0, body));
  await page.goto(`/read/${bookID}`);
  await page.waitForFunction(() => {
    const host = document.querySelector<HTMLElement & { __zrHandle?: ReaderViewHandle }>(
      '[data-zr-reader="reflow"]',
    );
    return Boolean(host?.__zrHandle?.getTTSSentences);
  });

  const readings = await page.locator('[data-zr-reader="reflow"]').evaluate(async (host) => {
    const handle = (host as HTMLElement & { __zrHandle: ReaderViewHandle }).__zrHandle;
    const results: Array<{ ms: number; prepared: number; serialized: number; text: string[] }> = [];
    const originalSegment = Intl.Segmenter.prototype.segment;
    const originalSerialize = XMLSerializer.prototype.serializeToString;
    let prepared = 0;
    let serialized = 0;
    Intl.Segmenter.prototype.segment = function (input) {
      if (this.resolvedOptions().granularity === 'sentence') prepared += 1;
      return originalSegment.call(this, input);
    };
    XMLSerializer.prototype.serializeToString = function (node) {
      if (node instanceof Document && node.documentElement.localName === 'speak') serialized += 1;
      return originalSerialize.call(this, node);
    };
    try {
      for (let run = 0; run < 6; run += 1) {
        prepared = 0;
        serialized = 0;
        const started = performance.now();
        const iterator = handle.getTTSSentences!('zr:v1:sec=0&blk=0&off=0')[Symbol.asyncIterator]();
        const text: string[] = [];
        try {
          for (let i = 0; i < 3; i += 1) {
            const next = await iterator.next();
            if (next.done) throw new Error('Speech source ended early');
            text.push(next.value.text);
          }
          if (run > 0) results.push({ ms: performance.now() - started, prepared, serialized, text });
        } finally {
          await iterator.return?.();
        }
      }
    } finally {
      Intl.Segmenter.prototype.segment = originalSegment;
      XMLSerializer.prototype.serializeToString = originalSerialize;
    }
    return results;
  });
  console.log('[speech preparation]', readings.map(({ ms, prepared, serialized }) => ({ ms, prepared, serialized })));
  for (const reading of readings) {
    expect(reading.text).toEqual(['这是朗读段落 1。', '这一句也会朗读。', '这是朗读段落 2。']);
    expect(reading.prepared).toBe(2);
    expect(reading.serialized).toBe(0);
  }
});

async function samples(context: BrowserContext, operation: 'reader_ready' | 'tts_first_audio') {
  const response = await context.request.get('/metrics');
  expect(response.ok()).toBeTruthy();
  const key = `z_reader_operation_duration_seconds_count{operation="${operation}"} `;
  const line = (await response.text()).split('\n').find(row => row.startsWith(key));
  return Number(line?.slice(key.length) ?? 0);
}

libraryTest('shelf click and warm reopen reuse the current chapter', async ({ page, context }) => {
  const title = `Shelf Journey ${libraryTest.info().repeatEachIndex}`;
  const id = await uploadPerformanceBook(context, largeEpub(undefined, undefined, 0, title));
  const before = await samples(context, 'reader_ready');
  const requests = { manifest: 0, chapter: 0, progress: 0 };
  page.on('request', request => {
    if (request.method() !== 'GET') return;
    const path = new URL(request.url()).pathname;
    if (path === `/api/books/${id}/manifest`) requests.manifest++;
    if (path === `/api/books/${id}/sections/0`) requests.chapter++;
    if (path === `/api/progress/${id}`) requests.progress++;
  });
  await page.goto('/shelf');
  const card = page.getByRole('button', { name: `阅读《${title}》`, exact: true });
  const open = async () => {
    await expect(card).toBeVisible();
    const start = Date.now();
    await card.click();
    await page.waitForFunction(() => document.querySelector('[data-zr-reader="reflow"]')
      ?.shadowRoot?.textContent?.includes('首章正文已就绪'));
    return Date.now() - start;
  };
  const firstMs = await open();
  await expect.poll(() => samples(context, 'reader_ready')).toBe(before + 1);
  expect(requests).toEqual({ manifest: 1, chapter: 1, progress: 1 });
  const expand = page.getByRole('button', { name: '展开操作栏' });
  if (await expand.isVisible()) await expand.click();
  await page.getByTitle('返回书库').click();
  const reopenMs = await open();
  await expect.poll(() => samples(context, 'reader_ready')).toBe(before + 2);
  console.log('[shelf to reader]', { firstMs, reopenMs, requests });
  expect(requests).toEqual({ manifest: 2, chapter: 1, progress: 2 });
});

libraryTest('shelf resume prefetches saved chapter directly without chapter zero', async ({ page, context }) => {
  const repeat = libraryTest.info().repeatEachIndex;
  const title = `Shelf Resume ${repeat}`;
  const id = await uploadPerformanceBook(context, multiChapterEpub(title, [
    '<h1>第一章</h1><p>第一章开篇正文。</p>',
    '<h1>第二章</h1><p>第二章过渡正文。</p>',
    '<h1>第三章正文已就绪</h1><p>已读进度恢复应当直接预取并渲染本章正文。</p>',
  ], repeat));
  const seeded = await context.request.post(`/api/progress/${id}`, {
    data: { cfi: 'zr:v1:sec=2&blk=0&off=0', percentage: 68, create_only: true },
  });
  expect(seeded.ok()).toBeTruthy();

  const before = await samples(context, 'reader_ready');
  const requests = { manifest: 0, chapter0: 0, chapter2: 0, progress: 0 };
  let progressListRequests = 0;
  page.on('request', request => {
    if (request.method() !== 'GET') return;
    const path = new URL(request.url()).pathname;
    if (path === `/api/books/${id}/manifest`) requests.manifest++;
    if (path === `/api/books/${id}/sections/0`) requests.chapter0++;
    if (path === `/api/books/${id}/sections/2`) requests.chapter2++;
    if (path === `/api/progress/${id}`) requests.progress++;
    if (path === '/api/progress') progressListRequests++;
  });

  const shelfLoaded = page.waitForResponse(response =>
    response.request().method() === 'GET' &&
    new URL(response.url()).pathname === '/api/books' &&
    response.ok(),
  );
  await page.goto('/shelf');
  const shelfPage = await (await shelfLoaded).json() as {
    books?: Array<{ id: string }>;
    progress?: Record<string, { cfi?: string; percentage?: number }>;
  };
  expect(shelfPage.books?.some(book => book.id === id)).toBe(true);
  expect(shelfPage.progress?.[id]).toMatchObject({
    cfi: 'zr:v1:sec=2&blk=0&off=0',
    percentage: 68,
  });
  const card = page.getByRole('button', { name: `阅读《${title}》`, exact: true });
  const open = async () => {
    await expect(card).toBeVisible();
    const start = Date.now();
    await card.click();
    await page.waitForFunction(() => document.querySelector('[data-zr-reader="reflow"]')
      ?.shadowRoot?.textContent?.includes('第三章正文已就绪'));
    return Date.now() - start;
  };
  const firstMs = await open();
  await expect.poll(() => samples(context, 'reader_ready')).toBe(before + 1);
  expect(requests).toEqual({ manifest: 1, chapter0: 0, chapter2: 1, progress: 1 });

  const expand = page.getByRole('button', { name: '展开操作栏' });
  if (await expand.isVisible()) await expand.click();
  await page.getByTitle('返回书库').click();
  const reopenMs = await open();
  await expect.poll(() => samples(context, 'reader_ready')).toBe(before + 2);
  console.log('[shelf resume reader]', { firstMs, reopenMs, requests });
  expect(requests).toEqual({ manifest: 2, chapter0: 0, chapter2: 1, progress: 2 });
  expect(progressListRequests).toBe(0);
});

libraryTest('real backend shelf, server-rendered large EPUB, cache reuse and first audio', async ({ page, context }) => {
  const epub = largeEpub(undefined, undefined, libraryTest.info().repeatEachIndex);
  const bookID = await uploadPerformanceBook(context, epub);
  await observe(page);
  const shelfStarted = Date.now();
  await page.goto('/shelf');
  await expect(page.getByText('Performance Reader', { exact: true }).first()).toBeVisible();
  const shelfMs = Date.now() - shelfStarted;
  expect(shelfMs).toBeLessThan(budgets.shelfContentMs);
  await page.evaluate(() => document.fonts.ready);
  await expect.poll(async () => (await metrics(page)).lcp).toBeGreaterThan(0);
  const manage = page.getByRole('button', { name: '更多书库操作' });
  await manage.click();
  const menu = page.getByRole('menu', { name: '书库操作' });
  await expect(menu).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(manage).toBeFocused();
  // Event Timing reports after presentation, including the frame that dismissed the menu.
  await page.evaluate(() => new Promise<void>(resolve => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  }));
  const shelf = await metrics(page);
  console.log('[shelf interaction]', shelf.interaction, shelf.slowestEvent);
  expect(shelf.lcp).toBeLessThan(budgets.shelfContentMs);
  expect(shelf.cls).toBeLessThanOrEqual(0.15);
  expect(shelf.interaction).toBeLessThanOrEqual(budgets.shelfInteractionMs);
  const cdp = await context.newCDPSession(page);
  sessions.set(page, cdp);
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', {
    offline: false, latency: 40, downloadThroughput: 8_000_000 / 8,
    uploadThroughput: 750_000 / 8,
  });
  let fileRequests = 0;
  let manifestRequests = 0;
  let sectionRequests = 0;
  page.on('request', request => {
    const url = request.url();
    if (url.includes(`/api/books/${bookID}/file`)) fileRequests++;
    if (url.includes(`/api/books/${bookID}/manifest`)) manifestRequests++;
    if (url.includes(`/api/books/${bookID}/sections/`)) sectionRequests++;
  });
  const readerStarted = Date.now();
  await page.goto(`/read/${bookID}`);
  await page.waitForFunction(() => {
    const host = document.querySelector('[data-zr-reader="reflow"]');
    return Boolean(host?.shadowRoot?.textContent?.includes('首章正文已就绪'));
  });
  const readerMs = Date.now() - readerStarted;
  const initial = await metrics(page);
  expect(readerMs).toBeLessThan(budgets.largeReaderContentMs);
  expect(initial.longestTask).toBeLessThan(budgets.readerLongestTaskMs);
  expect(fileRequests).toBe(0);
  expect(manifestRequests).toBeGreaterThanOrEqual(1);
  expect(sectionRequests).toBeGreaterThanOrEqual(1);
  await page.reload();
  await page.waitForFunction(() => {
    const host = document.querySelector('[data-zr-reader="reflow"]');
    return Boolean(host?.shadowRoot?.textContent?.includes('首章正文已就绪'));
  });
  const expand = page.getByRole('button', { name: '展开操作栏' });
  if (await expand.isVisible()) await expand.click();
  await expect(page.getByRole('heading', { name: 'Performance Reader' })).toBeVisible();
  expect(fileRequests).toBe(0);
  // Only the external speech provider is deterministic; auth, upload, rendering and metadata use Go.
  await page.route('**/api/voices', route => route.fulfill({ json: [] }));
  await page.route('**/api/ssml', route => route.fulfill({ contentType: 'audio/wav', body: wave() }));
  await page.evaluate(() => {
    document.addEventListener('click', event => {
      if (!(event.target instanceof Element)) return;
      if (event.target.closest('[data-reader-tts-trigger]')) {
        performance.mark('tts-open');
      } else if (event.target.closest('button[title="开始"]')) {
        performance.mark('tts-start');
      }
    }, { capture: true });
  });
  const playbackSamples = () => samples(context, 'tts_first_audio');
  const beforePlayback = await playbackSamples();
  await page.getByRole('button', { name: '朗读控制', exact: true }).first().click();
  await page.getByTitle('开始', { exact: true }).click();
  await expect.poll(async () => (await metrics(page)).firstAudio).toBeGreaterThan(0);
  await expect.poll(playbackSamples).toBe(beforePlayback + 1);
  const [ttsOpenedAt, playbackRequestedAt, play, metadata, data] = await page.evaluate(() =>
    ['tts-open', 'tts-start', 'tts-play', 'tts-loadedmetadata', 'tts-loadeddata']
      .map(name => performance.getEntriesByName(name, 'mark')[0]?.startTime),
  );
  const firstAudio = (await metrics(page)).firstAudio;
  const audioMs = firstAudio - ttsOpenedAt;
  console.log('[production reader]', { shelfMs, shelfLcpMs: shelf.lcp, shelfCls: shelf.cls,
    shelfInteractionMs: shelf.interaction, readerMs, audioMs,
    ttsOpenToStartMs: playbackRequestedAt - ttsOpenedAt, ttsStartToAudioMs: firstAudio - playbackRequestedAt,
    ttsStartToPlayMs: play - playbackRequestedAt, ttsPlayToMetadataMs: metadata - play,
    ttsMetadataToDataMs: data - metadata, ttsDataToPlayingMs: firstAudio - data,
    longestTaskMs: initial.longestTask, fileRequests, manifestRequests, sectionRequests, bytes: epub.length });
  expect(audioMs).toBeLessThan(budgets.firstAudioMs);
});
