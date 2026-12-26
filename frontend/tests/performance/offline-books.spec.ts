import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Route } from '@playwright/test';
import { unlockLibrary, uploadBook } from './library';

for (const pdf of [false, true]) {
  test(`offline ${pdf ? 'PDF page range' : 'EPUB'} survives a cold start and logout purges it`, async ({ page, context }) => {
    // Logout invalidates the session on the server, so use a separate login per test.
    await unlockLibrary(context.request);
    const name = pdf ? 'sample.pdf' : 'sample.epub';
    const data = Buffer.concat([readFileSync(path.join(__dirname, '../e2e/fixtures', name)),
      Buffer.from('\nOffline fixture\n')]);
    const id = await uploadBook(context.request, name, pdf ? 'application/pdf' : 'application/epub+zip', data);
    const title = `离线验收 ${id.slice(0, 8)}`;
    const response = await context.request.patch(`/api/books/${id}`, { data: { title } });
    expect(response.ok()).toBe(true);
    await page.goto('/shelf');
    await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
    await page.getByRole('button', { name: `更多操作：《${title}》` }).click();
    await page.getByRole('menuitem', { name: '保存到本机' }).click();
    const dialog = page.getByRole('dialog');
    if (pdf) {
      await dialog.getByLabel('指定页码').check();
      await dialog.getByLabel('结束页').fill('2');
      await dialog.getByLabel('起始页').fill('2');
    }
    await dialog.getByRole('button', { name: pdf ? '保存 1 页' : '保存整本' }).click();
    await expect(dialog).toBeHidden({ timeout: 30000 });
    const disconnect = (route: Route) => route.request().serviceWorker()
      ? route.abort('internetdisconnected') : route.fallback();
    await context.route('**/*', disconnect);
    await context.setOffline(true);
    await page.goto('/shelf');
    await page.getByRole('button', { name: new RegExp(title) }).first().click();
    const target = pdf ? page.locator('[data-page-index="1"] img[data-loaded="true"]')
      : page.locator('[data-zr-reader="reflow"] .zr-chapter-body');
    await expect(target).toBeVisible();
    await page.reload();
    await expect(target).toBeVisible();
    if (pdf) {
      await expect(page.locator('.zr-pdf-text-layer')).toContainText('Hello PDF Page 2');
    } else {
      await page.locator('#main-content').focus();
      await page.keyboard.press('ArrowRight');
      await expect(target).toContainText('第二章 续篇');
    }
    await page.goto('/shelf');
    await expect(page.getByRole('region', { name: '离线书库' })).toBeVisible();
    await context.unroute('**/*', disconnect);
    await context.setOffline(false);
    if (!pdf) await expect.poll(async () => (await (await context.request.get(`/api/progress/${id}`)).json()).cfi)
      .toMatch(/^zr:v1:sec=1/);
    await page.getByRole('button', { name: '账户与外观' }).click();
    await page.getByRole('menuitem', { name: '退出登录' }).click();
    await expect(page).toHaveURL(/\/login/);
    await expect.poll(() => page.evaluate(async () => (await caches.keys())
      .filter(key => key.startsWith('z-reader-copy-')))).toEqual([]);
  });
}
