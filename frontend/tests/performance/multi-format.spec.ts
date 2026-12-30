import { readFileSync } from 'node:fs';
import path from 'node:path';

import { expect, type Page } from '@playwright/test';

import { test, uploadBook } from './library';

const formats = [
  {
    extension: 'pdf',
    mimeType: 'application/pdf',
    first: 'Hello PDF Page 1',
    second: 'Hello PDF Page 2',
    locator: /^zr:v1:page=1(?:&|$)/,
  },
  {
    extension: 'mobi',
    mimeType: 'application/x-mobipocket-ebook',
    first: 'Hello MOBI Reader',
    second: 'Second MOBI Section',
    locator: /^zr:v1:sec=1(?:&|$)/,
  },
  {
    extension: 'azw3',
    mimeType: 'application/vnd.amazon.ebook',
    first: 'Hello AZW3 Reader',
    second: 'Second AZW3 Section',
    locator: /^zr:v1:sec=1(?:&|$)/,
  },
] as const;

const MAX_TALL_PDF_PAGE_TURNS = 8;

interface PagedViewportState {
  pages: number[];
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
}

function loadedPDFPage(page: Page, index: number) {
  return page.locator(`[data-page-index="${index}"] img[data-loaded="true"]`);
}

async function readPagedViewport(page: Page): Promise<PagedViewportState> {
  return page.locator('[data-zr-reader="paged"] .zr-pdf-scroll').evaluate(el => ({
    pages: Array.from(el.querySelectorAll<HTMLElement>('[data-page-index]'))
      .map(slot => Number(slot.dataset.pageIndex)),
    scrollTop: el.scrollTop,
    clientHeight: el.clientHeight,
    scrollHeight: el.scrollHeight,
  }));
}

async function advanceTallPDFToNextPage(page: Page, fromPage: number, toPage: number) {
  const reader = page.locator('#main-content');
  const initial = await readPagedViewport(page);
  expect(initial.pages).toEqual([fromPage]);
  expect(initial.scrollHeight).toBeGreaterThan(initial.clientHeight);
  expect(initial.scrollTop).toBe(0);

  // Tall pages scroll vertically within the current page before turning to the next physical page.
  await reader.press('ArrowRight');
  const afterFirstPress = await readPagedViewport(page);
  expect(afterFirstPress.pages).toEqual([fromPage]);
  expect(afterFirstPress.scrollTop).toBeGreaterThan(initial.scrollTop);
  await expect(page.locator(`[data-page-index="${toPage}"]`)).toHaveCount(0);
  await expect(loadedPDFPage(page, fromPage)).toBeVisible();

  let state = afterFirstPress;
  for (let turn = 0; turn < MAX_TALL_PDF_PAGE_TURNS && !state.pages.includes(toPage); turn += 1) {
    const previousScrollTop = state.scrollTop;
    await reader.press('ArrowRight');
    state = await readPagedViewport(page);
    if (!state.pages.includes(toPage)) {
      expect(state.pages).toEqual([fromPage]);
      expect(state.scrollTop).toBeGreaterThan(previousScrollTop);
    }
  }

  expect(state.pages).toEqual([toPage]);
  await expect(loadedPDFPage(page, toPage)).toBeVisible();
  const landed = await readPagedViewport(page);
  expect(landed.pages).toEqual([toPage]);
  expect(landed.scrollTop).toBe(0);
}

for (const format of formats) {
  test(`real ${format.extension.toUpperCase()} upload, turn, search jump and restore`, async ({
    page, context,
  }, testInfo) => {
    const name = `sample.${format.extension}`;
    const fixture = readFileSync(path.join(__dirname, '../e2e/fixtures', name));
    const bookID = await uploadBook(context.request, name, format.mimeType, fixture);
    const fileRoute = `/api/books/${bookID}/file`;
    const fullBookRequests: string[] = [];
    page.on('request', request => {
      if (new URL(request.url()).pathname === fileRoute) fullBookRequests.push(fileRoute);
    });

    const waitForContent = async (index: number, text: string) => {
      if (format.extension === 'pdf') {
        await expect(loadedPDFPage(page, index)).toBeVisible();
        await expect(page.locator(`[data-page-index="${index}"] .zr-pdf-text-layer`))
          .toContainText(text);
      } else {
        await expect(page.locator('[data-zr-reader="reflow"] .zr-chapter-body'))
          .toContainText(text);
      }
    };

    const started = performance.now();
    await page.goto(`/read/${bookID}`, { waitUntil: 'commit' });
    await waitForContent(0, format.first);
    const coldOpenMs = Math.round(performance.now() - started);
    const reader = page.locator('#main-content');
    if (format.extension === 'pdf') {
      await advanceTallPDFToNextPage(page, 0, 1);
    } else {
      await reader.press('ArrowRight');
    }
    await waitForContent(1, format.second);

    await reader.press('ArrowLeft');
    await waitForContent(0, format.first);

    const expand = page.getByRole('button', { name: '展开操作栏' });
    if (await expand.isVisible()) await expand.click();
    await page.getByRole('button', { name: '书内搜索' }).first().click();
    const dialog = page.getByRole('dialog', { name: '书内搜索' });
    const input = dialog.getByRole('searchbox', { name: '书内全文搜索' });
    const searchResponse = page.waitForResponse(response =>
      new URL(response.url()).pathname === `/api/books/${bookID}/content-search`,
    );
    await input.fill(format.second);
    await input.press('Enter');
    expect((await searchResponse).ok()).toBeTruthy();
    await dialog.getByRole('button').filter({ hasText: format.second }).first().click();
    await expect(dialog).toBeHidden();
    await waitForContent(1, format.second);
    await expect.poll(async () => {
      const response = await context.request.get(`/api/progress/${bookID}`);
      expect(response.ok()).toBeTruthy();
      return (await response.json()).cfi;
    }, { timeout: 12_000 }).toMatch(format.locator);

    await page.reload();
    await waitForContent(1, format.second);
    expect(fullBookRequests).toHaveLength(0);
    const measurement = { format: format.extension, bytes: fixture.length, coldOpenMs };
    console.log('[multiformat cold open]', measurement);
    await testInfo.attach('cold-open', {
      body: JSON.stringify(measurement),
      contentType: 'application/json',
    });
  });
}

test('real PDF saves progress and shows edited metadata on reopen', {
  tag: '@reader-smoke',
}, async ({ browser, page, context }) => {
  const name = 'sample.pdf';
  const fixture = readFileSync(path.join(__dirname, '../e2e/fixtures', name));
  const distinctFixture = Buffer.concat([fixture, Buffer.from('\n')]);
  const bookID = await uploadBook(
    context.request, 'reader-smoke.pdf', 'application/pdf', distinctFixture,
  );
  const readerPath = `/read/${bookID}`;
  const progressPath = `/api/progress/${bookID}`;

  await page.goto(readerPath);
  await expect(loadedPDFPage(page, 0)).toBeVisible();
  await advanceTallPDFToNextPage(page, 0, 1);
  await expect(loadedPDFPage(page, 1)).toBeVisible();
  await expect.poll(async () => {
    const response = await context.request.get(progressPath);
    expect(response.ok()).toBeTruthy();
    return (await response.json()).cfi;
  }, { timeout: 12_000 }).toMatch(/^zr:v1:page=1(?:&|$)/);

  const reopenedContext = await browser.newContext({
    baseURL: process.env.Z_READER_PERF_BASE_URL,
    storageState: { cookies: await context.cookies(), origins: [] },
  });
  try {
    const reopened = await reopenedContext.newPage();
    await reopened.goto(readerPath);
    await expect(loadedPDFPage(reopened, 1)).toBeVisible();
    await reopened.goto('/shelf');

    const title = '修订版 PDF';
    const author = '修订作者';
    const updated = await context.request.patch(`/api/books/${bookID}`, {
      data: { title, author },
    });
    expect(updated.ok()).toBeTruthy();

    await reopened.goto(readerPath);
    await expect(loadedPDFPage(reopened, 1)).toBeVisible();
    const expand = reopened.getByRole('button', { name: '展开操作栏' });
    if (await expand.isVisible()) await expand.click();
    await reopened.getByRole('button', { name: '目录', exact: true }).first().click();
    const toc = reopened.getByRole('dialog', { name: '目录', exact: true });
    await expect(toc.getByText(title, { exact: true })).toBeVisible();
    await expect(toc.getByText(author, { exact: true })).toBeVisible();
  } finally {
    await reopenedContext.close();
  }
});

test('real EPUB restores saved legacy CFI and writes a current locator', {
  tag: '@reader-smoke',
}, async ({ page, context }) => {
  const name = 'sample.epub';
  const fixture = readFileSync(path.join(__dirname, '../e2e/fixtures', name));
  const bookID = await uploadBook(context.request, name, 'application/epub+zip', fixture);
  const progressRoute = `/api/progress/${bookID}`;
  const seeded = await context.request.post(progressRoute, {
    data: { cfi: 'epubcfi(/6/4!/4/2/2)', percentage: 60, create_only: true },
  });
  expect(seeded.ok()).toBeTruthy();

  await page.goto(`/read/${bookID}`);
  await expect(page.locator('[data-zr-reader="reflow"] .zr-chapter-body'))
    .toContainText('第二章 续篇');
  await expect.poll(async () => {
    const response = await context.request.get(progressRoute);
    expect(response.ok()).toBeTruthy();
    return (await response.json()).cfi;
  }, { timeout: 12_000 }).toMatch(/^zr:v1:sec=1(?:&|$)/);
});
