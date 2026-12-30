import { expect, type Page, type Route } from '@playwright/test';
import sharp from 'sharp';
import { zipFixture } from './archive';
import { test, uploadBook } from './library';

const mime = 'application/vnd.comicbook+zip';
const MAX_TALL_PAGE_TURNS = 8;

async function readPagedViewport(page: Page) {
  return page.locator('[data-zr-reader="paged"] .zr-pdf-scroll').evaluate(el => ({
    pages: Array.from(el.querySelectorAll<HTMLElement>('[data-page-index]'))
      .map(slot => Number(slot.dataset.pageIndex)),
    scrollTop: el.scrollTop,
    clientHeight: el.clientHeight,
    scrollHeight: el.scrollHeight,
  }));
}

async function advancePagedToNextPage(page: Page, fromPage: number, toPage: number) {
  const reader = page.locator('#main-content');
  const initial = await readPagedViewport(page);
  expect(initial.pages).toEqual([fromPage]);
  expect(initial.scrollTop).toBe(0);

  if (initial.scrollHeight <= initial.clientHeight) {
    await reader.press('ArrowRight');
    const afterPress = await readPagedViewport(page);
    expect(afterPress.pages).toEqual([toPage]);
    return;
  }

  let state = initial;
  if (initial.scrollHeight > initial.clientHeight + 1) {
    // Zoomed overflowing pages scroll vertically within the current page before turning.
    await reader.press('ArrowRight');
    state = await readPagedViewport(page);
    expect(state.pages).toEqual([fromPage]);
    expect(state.scrollTop).toBeGreaterThan(initial.scrollTop);
    await expect(page.locator(`[data-page-index="${toPage}"]`)).toHaveCount(0);
  }

  for (let turn = 0; turn < MAX_TALL_PAGE_TURNS && !state.pages.includes(toPage); turn += 1) {
    const previousScrollTop = state.scrollTop;
    await reader.press('ArrowRight');
    state = await readPagedViewport(page);
    if (!state.pages.includes(toPage)) {
      expect(state.pages).toEqual([fromPage]);
      expect(state.scrollTop).toBeGreaterThan(previousScrollTop);
    }
  }
  expect(state.pages).toEqual([toPage]);
}

async function comicFixture() {
  const image = (width: number, background: string) => sharp({
    create: { width, height: 900, channels: 3, background },
  });
  return zipFixture([
    ['issue/10.png', await image(640, '#24568c').png().toBuffer(), true],
    ['issue/2.jpg', await image(600, '#ad5632').jpeg().toBuffer()],
    ['__MACOSX/._cover.jpg', 'ignored'],
  ]);
}

test('CBZ acquisition, natural order, page sync and offline restore @reader-smoke', async ({
  page, context, playwright, baseURL,
}) => {
  const archive = await comicFixture();
  const id = await uploadBook(context.request, 'issue.cbz', mime, archive);
  const title = `Comic ${id.slice(0, 8)}`;
  expect((await context.request.patch(`/api/books/${id}`, { data: { title } })).ok()).toBe(true);
  const client = await playwright.request.newContext({
    baseURL, httpCredentials: { username: 'reader', password: process.env.ACCESS_PASSWORD! },
  });
  try {
    const feed = await client.get('/opds', { params: { q: title } });
    expect(feed.status()).toBe(200);
    const links = await page.evaluate(xml => {
      const doc = new DOMParser().parseFromString(xml, 'application/xml');
      return Array.from(doc.querySelectorAll('entry link'), link => ({
        rel: link.getAttribute('rel'), href: link.getAttribute('href'), type: link.getAttribute('type'),
      }));
    }, await feed.text());
    const book = links.find(link => link.rel?.includes('/acquisition'));
    expect(book?.type).toBe(mime);
    const file = await client.get(new URL(book!.href!, feed.url()).href);
    expect(file.headers()['content-type']).toContain(mime);
    expect(await file.body()).toEqual(archive);
    const cover = links.find(link => link.rel?.includes('/image'));
    const preview = await client.get(new URL(cover!.href!, feed.url()).href);
    expect(preview.headers()['content-type']).toMatch(/^image\//);
  } finally {
    await client.dispose();
  }

  const textRequests: string[] = [];
  page.on('request', request => {
    if (request.url().includes(`/books/${id}/pages/`) && request.url().includes('/text')) {
      textRequests.push(request.url());
    }
  });
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto(`/read/${id}`);
  const image = (index: number) => page.locator(`[data-page-index="${index}"] img[data-loaded="true"]`);
  await expect(image(0)).toHaveJSProperty('naturalWidth', 600);
  await expect(page.getByRole('button', { name: '切换文本重排' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '书内搜索' })).toHaveCount(0);
  await page.getByRole('button', { name: '放大页面' }).click();
  await expect(page.getByRole('toolbar', { name: '页面缩放' })).toContainText('125%');
  await advancePagedToNextPage(page, 0, 1);
  await expect(image(1)).toHaveJSProperty('naturalWidth', 640);
  await expect.poll(async () => (await (await context.request.get(`/api/progress/${id}`)).json()).cfi,
    { timeout: 12_000 }).toMatch(/^zr:v1:page=1(?:&|$)/);
  await page.goto('/shelf');
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
  await page.getByRole('button', { name: '账户与外观' }).click();
  await page.getByRole('menuitem', { name: '连接 OPDS' }).click();
  const catalog = page.getByRole('dialog', { name: '连接 OPDS' });
  await expect(catalog.getByLabel('书库地址')).toHaveValue(new URL('/opds', page.url()).href);
  await expect(catalog).toContainText('reader');
  await page.keyboard.press('Escape');
  await expect(catalog).toBeHidden();
  await page.getByRole('button', { name: `更多操作：《${title}》` }).click();
  await page.getByRole('menuitem', { name: '保存到本机' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: '保存整本' }).click();
  await expect(dialog).toBeHidden({ timeout: 30_000 });
  const disconnect = (route: Route) => route.request().serviceWorker()
    ? route.abort('internetdisconnected') : route.fallback();
  await context.route('**/*', disconnect);
  await context.setOffline(true);
  await page.goto(`/read/${id}`);
  await expect(image(1)).toHaveJSProperty('naturalWidth', 640);
  await expect(image(1)).toHaveAttribute('src', /\/_zr_read\/.*\/media\/pages\/1$/);
  await page.locator('#main-content').press('ArrowLeft');
  await expect(image(0)).toHaveJSProperty('naturalWidth', 600);
  expect(textRequests).toEqual([]);
});

async function multiPageComicFixture(count: number) {
  const palette = ['#24568c', '#ad5632', '#2d6a4f', '#6d597a', '#b56576', '#355070'];
  const entries: Array<[string, Buffer]> = [];
  for (let i = 0; i < count; i += 1) {
    const buffer = await sharp({
      create: {
        width: 600 + i * 20,
        height: 900,
        channels: 3,
        background: palette[i % palette.length],
      },
    }).png().toBuffer();
    entries.push([`issue/${i + 1}.png`, buffer]);
  }
  return zipFixture(entries);
}

test('reuses prefetched CBZ pages with zero extra requests and settles rapid turns, zoom, and mobile swipe', async ({
  page, context,
}, testInfo) => {
  const archive = await multiPageComicFixture(6);
  const id = await uploadBook(context.request, 'rapid-comic.cbz', mime, archive);

  const pageRequests = new Map<number, number>();
  page.on('request', (request) => {
    const match = new URL(request.url()).pathname.match(
      new RegExp(`^/api/books/${id}/pages/(\\d+)/image$`),
    );
    if (!match) return;
    const index = Number(match[1]);
    pageRequests.set(index, (pageRequests.get(index) ?? 0) + 1);
  });

  await page.setViewportSize({ width: 390, height: 844 });
  const prefetchPage1 = page.waitForResponse(
    (res) => new URL(res.url()).pathname === `/api/books/${id}/pages/1/image` && res.ok(),
  );
  await page.goto(`/read/${id}`);
  const loadedImage = (index: number) =>
    page.locator(`[data-page-index="${index}"] img[data-loaded="true"]`);
  await expect(loadedImage(0)).toHaveJSProperty('naturalWidth', 600);
  await (await prefetchPage1).finished();
  await page.evaluate(() => new Promise((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(resolve)),
  ));

  const page1RequestsBeforeTurn = pageRequests.get(1) ?? 0;
  expect(page1RequestsBeforeTurn).toBeGreaterThanOrEqual(1);

  await page.locator('#main-content').focus();
  await page.evaluate(() => {
    const reader = document.querySelector('#main-content')!;
    const recordStart = (event: Event) => {
      if (!(event instanceof KeyboardEvent) || event.key !== 'ArrowRight') return;
      performance.mark('cbz-turn-start');
      reader.removeEventListener('keydown', recordStart, true);
    };
    reader.addEventListener('keydown', recordStart, true);
    const observer = new MutationObserver(() => {
      const loaded = reader.querySelector<HTMLImageElement>(
        '[data-page-index="1"] img[data-loaded="true"]',
      );
      if (!loaded?.naturalWidth || !performance.getEntriesByName('cbz-turn-start').length) return;
      performance.mark('cbz-turn-end');
      observer.disconnect();
    });
    observer.observe(reader, {
      subtree: true, childList: true, attributes: true, attributeFilter: ['data-loaded'],
    });
  });

  await page.keyboard.press('ArrowRight');
  await expect(loadedImage(1)).toHaveJSProperty('naturalWidth', 620);
  await page.waitForFunction(() => performance.getEntriesByName('cbz-turn-end').length > 0);
  const prefetchedTurnMs = await page.evaluate(() => {
    const start = performance.getEntriesByName('cbz-turn-start', 'mark')[0].startTime;
    const end = performance.getEntriesByName('cbz-turn-end', 'mark')[0].startTime;
    return Math.round(end - start);
  });
  expect(pageRequests.get(1)).toBe(page1RequestsBeforeTurn);
  await expect(page.locator('[data-page-index]')).toHaveCount(1);
  await expect(page.locator('[data-zr-page-outgoing]')).toHaveCount(0);

  // Rapid continuous page turns: 1 -> 2 -> 3 -> 4 -> 5.
  for (let step = 0; step < 4; step += 1) {
    await page.keyboard.press('ArrowRight');
  }
  await expect(loadedImage(5)).toHaveJSProperty('naturalWidth', 700);
  await expect(page.locator('[data-page-index]')).toHaveCount(1);
  await expect(page.locator('[data-zr-page-outgoing]')).toHaveCount(0);
  await expect.poll(async () => {
    const response = await context.request.get(`/api/progress/${id}`);
    expect(response.ok()).toBeTruthy();
    return (await response.json()).cfi;
  }, { timeout: 12_000 }).toMatch(/^zr:v1:page=5(?:&|$)/);

  // Zoom in and verify mobile touch pan vs edge swipe and pinch safety.
  const zoomIn = page.getByRole('button', { name: '放大页面' });
  await zoomIn.click();
  await zoomIn.click();
  await expect(page.getByRole('toolbar', { name: '页面缩放' })).toContainText('150%');
  await expect(loadedImage(5)).toHaveJSProperty('naturalWidth', 700);

  const dispatchSwipe = async (startX: number, endX: number, twoFingers = false) => {
    await page.evaluate(({ sx, ex, pinch }) => {
      const target = document.querySelector<HTMLElement>('[data-page-index="5"]') ??
        document.querySelector<HTMLElement>('.zr-pdf-scroll')!;
      const makeTouch = (id: number, x: number, y = 320) =>
        new Touch({ identifier: id, target, clientX: x, clientY: y, pageX: x, pageY: y });
      const t1Start = makeTouch(1, sx);
      target.dispatchEvent(new TouchEvent('touchstart', {
        bubbles: true, cancelable: true, composed: true,
        touches: [t1Start], targetTouches: [t1Start], changedTouches: [t1Start],
      }));
      if (pinch) {
        const t2 = makeTouch(2, sx + 40, 340);
        target.dispatchEvent(new TouchEvent('touchmove', {
          bubbles: true, cancelable: true, composed: true,
          touches: [t1Start, t2], targetTouches: [t1Start, t2], changedTouches: [t2],
        }));
      }
      const t1End = makeTouch(1, ex);
      target.dispatchEvent(new TouchEvent('touchend', {
        bubbles: true, cancelable: true, composed: true,
        touches: [], targetTouches: [], changedTouches: [t1End],
      }));
    }, { sx: startX, ex: endX, pinch: twoFingers });
  };

  // Pan inside zoomed scroll viewport -> must stay on page 5.
  await page.evaluate(() => {
    const scroll = document.querySelector<HTMLElement>('.zr-pdf-scroll')!;
    scroll.scrollLeft = Math.max(40, Math.floor((scroll.scrollWidth - scroll.clientWidth) / 2));
  });
  await dispatchSwipe(80, 260);
  await expect(loadedImage(5)).toBeVisible();

  // Multi-touch pinch at left edge -> must stay on page 5.
  await page.evaluate(() => {
    document.querySelector<HTMLElement>('.zr-pdf-scroll')!.scrollLeft = 0;
  });
  await dispatchSwipe(80, 260, true);
  await expect(loadedImage(5)).toBeVisible();

  // Single-finger swipe right from left edge -> turns cleanly to page 4.
  await dispatchSwipe(80, 260);
  await expect(loadedImage(4)).toHaveJSProperty('naturalWidth', 680);
  await expect(page.locator('[data-page-index]')).toHaveCount(1);
  await expect(page.locator('[data-zr-page-outgoing]')).toHaveCount(0);

  await testInfo.attach('cbz-prefetch-and-turns', {
    body: JSON.stringify({
      prefetchedTurnMs,
      page1Requests: pageRequests.get(1) ?? 0,
    }),
    contentType: 'application/json',
  });
});
