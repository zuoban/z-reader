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

function loadedPDFPage(page: Page, index: number) {
  return page.locator(`[data-page-index="${index}"] img[data-loaded="true"]`);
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
    await reader.press('ArrowRight');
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

test('real EPUB restores saved legacy CFI and writes a current locator', async ({ page, context }) => {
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
