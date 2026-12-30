import { expect, type Page } from '@playwright/test';

import { test, uploadBook } from './library';

const pageCount = 320;
const missingQuery = 'z-reader benchmark phrase absent from all pages';
const searchConcurrency = 4;
const MAX_TALL_PDF_SCROLL_STEPS = 8;

async function readPagedViewport(page: Page) {
  return page.locator('[data-zr-reader="paged"] .zr-pdf-scroll').evaluate(el => ({
    pages: Array.from(el.querySelectorAll<HTMLElement>('[data-page-index]'))
      .map(slot => Number(slot.dataset.pageIndex)),
    scrollTop: el.scrollTop,
    clientHeight: el.clientHeight,
    scrollHeight: el.scrollHeight,
  }));
}

async function scrollPDFPageToBottom(
  page: Page,
  pageIndex: number,
  options: { expectOverflow?: boolean } = {},
): Promise<boolean> {
  let state = await readPagedViewport(page);
  expect(state.pages).toEqual([pageIndex]);
  const hasOverflow = state.scrollHeight > state.clientHeight + 1;
  if (options.expectOverflow === true) {
    expect(state.scrollHeight).toBeGreaterThan(state.clientHeight + 1);
  } else if (options.expectOverflow === false) {
    expect(state.scrollHeight).toBeLessThanOrEqual(state.clientHeight);
  }
  if (!hasOverflow) return false;

  const initialScrollTop = state.scrollTop;
  let scrolled = false;
  for (
    let step = 0;
    step < MAX_TALL_PDF_SCROLL_STEPS &&
      state.scrollHeight - state.clientHeight - state.scrollTop > 1;
    step += 1
  ) {
    const previousScrollTop = state.scrollTop;
    await page.keyboard.press('ArrowRight');
    state = await readPagedViewport(page);
    expect(state.pages).toEqual([pageIndex]);
    if (state.scrollTop <= previousScrollTop) break;
    scrolled = true;
  }

  expect(scrolled).toBe(true);
  expect(state.scrollTop).toBeGreaterThan(initialScrollTop);
  expect(state.pages).toEqual([pageIndex]);
  expect(state.scrollHeight - state.clientHeight - state.scrollTop).toBeLessThanOrEqual(1);
  return true;
}

function longPdf(variant: string, mixedPageHeights = false, pages = pageCount): Buffer {
  const catalog = 1;
  const pageTree = 2;
  const font = 3;
  const firstPage = 4;
  const pageReferences = Array.from({ length: pages }, (_, index) =>
    `${firstPage + index * 2} 0 R`,
  );
  const objects = [
    `<< /Type /Catalog /Pages ${pageTree} 0 R >>`,
    `<< /Type /Pages /Kids [${pageReferences.join(' ')}] /Count ${pages} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];

  for (let index = 0; index < pages; index += 1) {
    const streamID = firstPage + index * 2 + 1;
    const lines = Array.from({ length: 20 }, (_, line) =>
      `(Page ${index + 1}, line ${line + 1}: first edition reference text.) Tj T*`,
    );
    const content = `BT\n/F1 12 Tf\n22 TL\n72 720 Td\n${lines.join('\n')}\nET\n`;
    const height = mixedPageHeights ? 792 + (index % 3) * 80 : 792;
    objects.push(
      `<< /Type /Page /Parent ${pageTree} 0 R /MediaBox [0 0 612 ${height}] ` +
        `/Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${streamID} 0 R >>`,
      `<< /Length ${content.length} >>\nstream\n${content}endstream`,
    );
  }

  const parts = [`%PDF-1.7\n% Benchmark ${variant}\n`];
  const offsets = ['0000000000 65535 f \n'];
  let position = parts[0].length;
  for (const [index, object] of objects.entries()) {
    offsets.push(`${String(position).padStart(10, '0')} 00000 n \n`);
    const entry = `${index + 1} 0 obj\n${object}\nendobj\n`;
    parts.push(entry);
    position += entry.length;
  }
  parts.push(
    `xref\n0 ${offsets.length}\n${offsets.join('')}` +
      `trailer\n<< /Size ${offsets.length} /Root ${catalog} 0 R >>\nstartxref\n${position}\n%%EOF\n`,
  );
  return Buffer.from(parts.join(''), 'ascii');
}

async function observeNextPage(page: Page) {
  await page.evaluate(() => {
    const reader = document.querySelector('#main-content');
    if (!reader) throw new Error('Reader viewport missing');
    const recordStart = (event: Event) => {
      if (!(event instanceof KeyboardEvent) || event.key !== 'ArrowRight') return;
      performance.mark('pdf-turn-start');
      reader.removeEventListener('keydown', recordStart, true);
    };
    reader.addEventListener('keydown', recordStart, true);
    const observer = new MutationObserver(() => {
      const loaded = reader.querySelector<HTMLImageElement>(
        '[data-page-index="1"] img[data-loaded="true"]',
      );
      if (!loaded?.naturalWidth || !performance.getEntriesByName('pdf-turn-start').length) return;
      performance.mark('pdf-turn-end');
      observer.disconnect();
    });
    observer.observe(reader, { subtree: true, childList: true, attributes: true,
      attributeFilter: ['data-loaded'] });
  });
}

async function startContentSearch(page: Page, bookID: string) {
  const status = await page.evaluate(async ({ bookID, query }) => {
    const params = new URLSearchParams({ q: query });
    const response = await fetch(`/api/books/${bookID}/content-search?${params}`);
    if (response.ok) {
      performance.mark('pdf-search-start');
      void response.text().then(text => {
        const lastLine = text.trimEnd().split('\n').pop() ?? '';
        const event = JSON.parse(lastLine);
        if (event.type !== 'done' || event.total !== 0 || event.skipped_sections) {
          throw new Error('Full PDF search did not complete successfully');
        }
        performance.mark('pdf-search-end');
      }).catch(() => {
        performance.mark('pdf-search-failed');
      });
    }
    return response.status;
  }, { bookID, query: missingQuery });
  expect(status).toBe(200);
}

test('restores a distant page after scrolling and zooming a mixed-height PDF', async ({
  page, context,
}, testInfo) => {
  const bookID = await uploadBook(context.request, 'mixed-height.pdf', 'application/pdf',
    longPdf(`mixed-height-${testInfo.repeatEachIndex}`, true));
  await page.addInitScript(() => {
    localStorage.setItem('z-reader-theme', JSON.stringify({ flow: 'scrolled' }));
  });
  await page.goto(`/read/${bookID}`);
  await expect(page.locator('[data-page-index="0"] img[data-loaded="true"]')).toBeInViewport();

  const scrollToPage = async (index: number) => {
    const viewport = page.locator('.zr-pdf-scroll');
    await viewport.hover();
    const delta = await viewport.evaluate((scroll, i) => {
      // Only the viewport exists in the DOM. Sum the fixture's known MediaBox heights.
      const width = scroll.querySelector('.zr-pdf-page')!.getBoundingClientRect().width;
      const height = (page: number) => width * (792 + (page % 3) * 80) / 612;
      let top = parseFloat(getComputedStyle(scroll).paddingTop);
      for (let page = 0; page < i; page++) top += height(page) + 16;
      return top + height(i) / 2 - scroll.clientHeight * 0.35 - scroll.scrollTop;
    }, index);
    // Reader progress distinguishes user navigation from a layout-driven scroll.
    await page.mouse.wheel(0, delta);
  };

  const status = page.getByRole('button', { name: /^(展开操作栏|收起顶部操作栏)$/ });
  await scrollToPage(160);
  await expect(status).toHaveAccessibleDescription(/第 161\/320 页/);
  await expect(page.locator('[data-page-index="0"]')).toHaveCount(0);
  await expect(page.locator('[data-page-index="160"] img')).toBeInViewport();
  await page.getByRole('button', { name: '放大页面' }).click();
  await scrollToPage(249);
  await expect(status).toHaveAccessibleDescription(/第 250\/320 页/);
  await expect.poll(async () => {
    const response = await context.request.get(`/api/progress/${bookID}`);
    expect(response.ok()).toBeTruthy();
    return (await response.json()).cfi;
  }, { timeout: 12_000 }).toMatch(/^zr:v1:page=249(?:&|$)/);

  await page.reload();
  await expect(page.locator('[data-page-index="249"] img[data-loaded="true"]')).toBeInViewport();
});

test('measures first PDF page and next-page latency during full-book search', async ({
  page, context,
}, testInfo) => {
  const measurements = [];
  for (const scenario of ['idle', 'search']) {
    const pdf = longPdf(`${scenario}-${testInfo.repeatEachIndex}`);
    const bookID = await uploadBook(context.request, `benchmark-${scenario}.pdf`,
      'application/pdf', pdf);
    const started = performance.now();
    await page.goto(`/read/${bookID}`, { waitUntil: 'commit' });
    await expect(page.locator('[data-page-index="0"] img[data-loaded="true"]')).toBeVisible();
    const coldOpenMs = Math.round(performance.now() - started);
    await page.locator('#main-content').focus();
    await scrollPDFPageToBottom(page, 0, { expectOverflow: true });
    await expect(page.locator('[data-page-index="1"]')).toHaveCount(0);
    await observeNextPage(page);
    if (scenario === 'search') await startContentSearch(page, bookID);
    await page.keyboard.press('ArrowRight');
    await page.waitForFunction(() => performance.getEntriesByName('pdf-turn-end').length > 0);
    if (scenario === 'search') {
      await page.waitForFunction(() => performance.getEntriesByType('mark')
        .some(entry => entry.name === 'pdf-search-end' || entry.name === 'pdf-search-failed'));
    }
    const timings = await page.evaluate(() => {
      const mark = (name: string) => performance.getEntriesByName(name, 'mark')[0]?.startTime;
      const start = mark('pdf-turn-start');
      const end = mark('pdf-turn-end');
      const searchStart = mark('pdf-search-start');
      const searchEnd = mark('pdf-search-end');
      return {
        turnMs: Math.round(end - start),
        searchMs: searchEnd === undefined ? undefined : Math.round(searchEnd - searchStart),
        overlapped: searchEnd !== undefined && searchStart <= start && start < searchEnd,
        pageLoadedBeforeSearchFinished: searchEnd === undefined ? undefined : end < searchEnd,
      };
    });
    const measurement = { scenario, pages: pageCount, bytes: pdf.length, coldOpenMs, ...timings };
    console.log('[PDF search contention]', measurement);
    measurements.push(measurement);
    if (scenario === 'search') {
      expect(timings.searchMs, 'full text search must complete').toBeGreaterThan(0);
      expect(timings.overlapped, 'page turn must begin while search is in flight').toBeTruthy();
    }
  }
  await testInfo.attach('pdf-search-contention', {
    body: JSON.stringify(measurements),
    contentType: 'application/json',
  });
});

async function completedSearches(baseURL: string) {
  const response = await fetch(new URL('/metrics', baseURL));
  expect(response.ok).toBeTruthy();
  const metrics = await response.text();
  const entry = metrics.match(
    /^z_reader_http_requests_total\{method="GET",path="\/api\/books\/:id\/content-search",status="200"\} (\d+)$/m,
  );
  return Number(entry?.[1] ?? 0);
}

async function beginColdSearch(url: URL, cookie: string, signal: AbortSignal) {
  const response = await fetch(url, { headers: { cookie }, signal });
  expect(response.status).toBe(200);
  if (!response.body) throw new Error('PDF search stream is missing');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  async function nextLine() {
    while (!pending.includes('\n')) {
      const { done, value } = await reader.read();
      if (done) return null;
      pending += decoder.decode(value, { stream: true });
    }
    const newline = pending.indexOf('\n');
    const line = pending.slice(0, newline);
    pending = pending.slice(newline + 1);
    return JSON.parse(line);
  }

  const first = await nextLine();
  expect(first).toMatchObject({ type: 'progress', progress: 1 / pageCount });
  const completion = (async () => {
    try {
      let event = await nextLine();
      while (event && event.type !== 'done') event = await nextLine();
      return { event, endedAt: performance.now(), aborted: false };
    } catch (error) {
      if (!signal.aborted) throw error;
      return { event: null, endedAt: performance.now(), aborted: true };
    }
  })();
  void completion.catch(() => {});
  return { completion };
}

for (const scenario of ['idle', 'concurrent', 'cancel'] as const) {
  test(`measures a cold PDF page jump with ${scenario} search load`, async ({
    page, context, baseURL,
  }, testInfo) => {
    if (!baseURL) throw new Error('Production performance base URL is required');
    const variant = `${scenario}-${testInfo.repeatEachIndex}`;
    const bookID = await uploadBook(context.request, `cold-jump-${variant}.pdf`,
      'application/pdf', longPdf(`jump-${variant}`));
    const targetPage = Math.round((pageCount - 1) / 2);
    const imagePath = `/api/books/${bookID}/pages/${targetPage}/image`;
    const targetImage = `[data-page-index="${targetPage}"] img[data-loaded="true"]`;
    const imageRequests: string[] = [];
    page.on('request', request => {
      if (new URL(request.url()).pathname === imagePath) imageRequests.push(request.url());
    });

    await page.goto(`/read/${bookID}`);
    await expect(page.locator('[data-page-index="0"] img[data-loaded="true"]')).toBeVisible();
    const expand = page.getByRole('button', { name: '展开操作栏' });
    if (await expand.isVisible()) await expand.click();
    await page.getByRole('button', { name: '目录', exact: true }).first().click();
    const jump = page.getByRole('slider', { name: '跳转阅读进度' });
    await expect(jump).toBeVisible();

    const searchURLs: URL[] = [];
    if (scenario !== 'idle') {
      for (let index = 0; index < searchConcurrency; index += 1) {
        const name = `cold-search-${variant}-${index}`;
        const id = await uploadBook(context.request, `${name}.pdf`,
          'application/pdf', longPdf(name));
        const manifest = await context.request.get(`/api/books/${id}/manifest`);
        expect(manifest.ok()).toBeTruthy();
        const url = new URL(`/api/books/${id}/content-search`, baseURL);
        url.searchParams.set('q', missingQuery);
        searchURLs.push(url);
      }
    }

    await page.evaluate(selector => {
      const observer = new MutationObserver(() => {
        const image = document.querySelector<HTMLImageElement>(selector);
        if (!image?.naturalWidth) return;
        performance.mark('cold-page-loaded');
        observer.disconnect();
      });
      observer.observe(document.querySelector('#main-content')!, {
        subtree: true, childList: true, attributes: true, attributeFilter: ['data-loaded'],
      });
    }, targetImage);
    const cookie = (await context.cookies()).map(({ name, value }) => `${name}=${value}`).join('; ');
    const completedBefore = await completedSearches(baseURL);
    const controller = new AbortController();
    try {
      const searches = await Promise.all(searchURLs.map(url =>
        beginColdSearch(url, cookie, controller.signal)));
      expect(imageRequests).toHaveLength(0);
      const imageRequest = page.waitForRequest(request =>
        new URL(request.url()).pathname === imagePath);
      const jumpStartedAt = performance.now();
      await jump.evaluate(element => {
        const input = element as HTMLInputElement;
        performance.mark('cold-page-jump');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        setter?.call(input, '50');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await imageRequest;

      let cancelToHandlersFinishedMs: number | undefined;
      if (scenario === 'cancel') {
        expect(await completedSearches(baseURL)).toBe(completedBefore);
        const canceledAt = performance.now();
        controller.abort();
        await expect.poll(() => completedSearches(baseURL), {
          intervals: [20, 50, 100],
        }).toBe(completedBefore + searchConcurrency);
        cancelToHandlersFinishedMs = Math.round(performance.now() - canceledAt);
      }

      await expect(page.locator(targetImage)).toBeVisible();
      const timings = await page.evaluate(path => {
        const start = performance.getEntriesByName('cold-page-jump')[0].startTime;
        const end = performance.getEntriesByName('cold-page-loaded')[0].startTime;
        const resource = performance.getEntriesByType('resource').find(
          entry => new URL(entry.name).pathname === path,
        ) as PerformanceResourceTiming | undefined;
        if (!resource?.transferSize) throw new Error('Target page was not loaded from the network');
        return {
          pageReadyMs: Math.round(end - start),
          imageFirstByteMs: Math.round(resource.responseStart - resource.requestStart),
        };
      }, imagePath);
      const results = await Promise.all(searches.map(search => search.completion));
      for (const result of results) {
        expect(result.endedAt).toBeGreaterThan(jumpStartedAt);
        if (scenario === 'cancel') {
          expect(result.aborted).toBe(true);
        } else {
          expect(result.event).toMatchObject({ type: 'done', total: 0 });
          expect(result.event.skipped_sections ?? 0).toBe(0);
        }
      }
      expect(imageRequests).toHaveLength(1);
      const measurement = {
        scenario, searches: searches.length, targetPage: targetPage + 1, ...timings,
        cancelToHandlersFinishedMs,
      };
      console.log('[PDF cold jump]', measurement);
      await testInfo.attach('pdf-cold-jump', {
        body: JSON.stringify(measurement),
        contentType: 'application/json',
      });
    } finally {
      controller.abort();
    }
  });
}

test('reuses prefetched PDF pages without duplicate fetches and settles rapid turns and zoom cleanly', async ({
  page, context,
}, testInfo) => {
  const bookID = await uploadBook(
    context.request,
    'pdf-rapid-turns.pdf',
    'application/pdf',
    longPdf(`rapid-turns-${testInfo.repeatEachIndex}`, false, 12),
  );
  const pageRequests = new Map<number, number>();
  const textRequests = new Map<number, number>();
  page.on('request', (request) => {
    const pathname = new URL(request.url()).pathname;
    const match = pathname.match(
      new RegExp(`^/api/books/${bookID}/pages/(\\d+)/(image|text)$`),
    );
    if (!match) return;
    const index = Number(match[1]);
    const map = match[2] === 'image' ? pageRequests : textRequests;
    map.set(index, (map.get(index) ?? 0) + 1);
  });

  const prefetchPage1 = page.waitForResponse(
    (res) => new URL(res.url()).pathname === `/api/books/${bookID}/pages/1/image` && res.ok(),
  );
  await page.goto(`/read/${bookID}`);
  await expect(page.locator('[data-page-index="0"] img[data-loaded="true"]')).toBeVisible();
  await (await prefetchPage1).finished();
  await page.evaluate(() => new Promise((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(resolve)),
  ));

  const page1RequestsBeforeTurn = pageRequests.get(1) ?? 0;
  expect(page1RequestsBeforeTurn).toBeGreaterThanOrEqual(1);

  await page.locator('#main-content').focus();
  await scrollPDFPageToBottom(page, 0, { expectOverflow: true });
  await expect(page.locator('[data-page-index="1"]')).toHaveCount(0);
  await observeNextPage(page);
  await page.keyboard.press('ArrowRight');
  await page.waitForFunction(() => performance.getEntriesByName('pdf-turn-end').length > 0);
  await expect(page.locator('[data-page-index="1"] img[data-loaded="true"]')).toBeVisible();
  expect(pageRequests.get(1)).toBe(page1RequestsBeforeTurn);
  await expect(page.locator('[data-page-index]')).toHaveCount(1);
  await expect(page.locator('[data-zr-page-outgoing]')).toHaveCount(0);

  const prefetchedTurnMs = await page.evaluate(() => {
    const start = performance.getEntriesByName('pdf-turn-start', 'mark')[0].startTime;
    const end = performance.getEntriesByName('pdf-turn-end', 'mark')[0].startTime;
    return Math.round(end - start);
  });

  // Rapid continuous turns: 1 -> 2 -> 3 -> 4 -> 5.
  // Tall already-loaded pages scroll to bottom before advancing; cold in-flight turns advance directly.
  await scrollPDFPageToBottom(page, 1, { expectOverflow: true });
  await page.keyboard.press('ArrowRight');
  const page2State = await page.evaluate(() => {
    const scroll = document.querySelector<HTMLElement>('[data-zr-reader="paged"] .zr-pdf-scroll');
    const slot = scroll?.querySelector<HTMLElement>('[data-page-index]');
    return {
      pageIndex: slot ? Number(slot.dataset.pageIndex) : -1,
      hasOutgoing: Boolean(document.querySelector('[data-zr-page-outgoing]')),
      remainingScroll: scroll ? scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop : 0,
    };
  });
  expect(page2State.pageIndex).toBe(2);
  if (!page2State.hasOutgoing && page2State.remainingScroll > 1) {
    await page.keyboard.press('ArrowRight');
  }
  for (let step = 0; step < 3; step += 1) {
    await page.keyboard.press('ArrowRight');
  }
  let currentPage = await page.evaluate(() =>
    Number(
      document.querySelector<HTMLElement>('[data-zr-reader="paged"] [data-page-index]')
        ?.dataset.pageIndex ?? -1,
    ),
  );
  for (let step = 0; step < 8 && currentPage < 5; step += 1) {
    await page.keyboard.press('ArrowRight');
    currentPage = await page.evaluate(() =>
      Number(
        document.querySelector<HTMLElement>('[data-zr-reader="paged"] [data-page-index]')
          ?.dataset.pageIndex ?? -1,
      ),
    );
  }
  expect(currentPage).toBe(5);
  await expect(page.locator('[data-page-index="5"] img[data-loaded="true"]')).toBeVisible();
  await expect(page.locator('[data-page-index="5"] .zr-pdf-text-span').first()).toBeVisible();
  expect(textRequests.get(3) ?? 0).toBe(0);
  expect(textRequests.get(4) ?? 0).toBe(0);
  expect(textRequests.get(5) ?? 0).toBeGreaterThanOrEqual(1);
  await expect(page.locator('[data-page-index]')).toHaveCount(1);
  await expect(page.locator('[data-zr-page-outgoing]')).toHaveCount(0);
  await expect.poll(async () => {
    const response = await context.request.get(`/api/progress/${bookID}`);
    expect(response.ok()).toBeTruthy();
    return (await response.json()).cfi;
  }, { timeout: 12_000 }).toMatch(/^zr:v1:page=5(?:&|$)/);

  // Rapid zoom steps: 100% -> 125% -> 150% -> 200%, upgrading cleanly without ghosting.
  const zoomIn = page.getByRole('button', { name: '放大页面' });
  await zoomIn.click();
  await zoomIn.click();
  await zoomIn.click();
  await expect(page.getByRole('toolbar', { name: '页面缩放' })).toContainText('200%');
  await expect(page.locator('[data-page-index="5"] img[data-loaded="true"]')).toHaveAttribute(
    'src',
    /\/pages\/5\/image\?w=2000$/,
  );
  await expect(page.locator('[data-page-index]')).toHaveCount(1);
  await expect(page.locator('[data-zr-page-outgoing]')).toHaveCount(0);

  await testInfo.attach('pdf-prefetch-rapid-turns', {
    body: JSON.stringify({
      prefetchedTurnMs,
      page1Requests: pageRequests.get(1) ?? 0,
    }),
    contentType: 'application/json',
  });
});
