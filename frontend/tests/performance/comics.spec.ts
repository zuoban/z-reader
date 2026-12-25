import { expect, type Route } from '@playwright/test';
import sharp from 'sharp';
import { zipFixture } from './archive';
import { test, uploadBook } from './library';

const mime = 'application/vnd.comicbook+zip';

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
  await page.locator('#main-content').press('ArrowRight');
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
