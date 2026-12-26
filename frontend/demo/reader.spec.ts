import { expect, test } from '@playwright/test';

test('read-only demo keeps annotations and progress in the tab', async ({ page, context }) => {
  const unexpected: string[] = [];
  page.on('request', request => {
    if (request.method() !== 'GET' || request.url().includes('/api/')) unexpected.push(request.url());
  });
  await page.goto('./');
  await expect(page.getByRole('article')).toHaveCount(6);
  await expect(page.locator('input[type=file]')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '更多书库操作' })).toHaveCount(0);
  await page.getByRole('button', { name: '阅读《潮汐来信》' }).click();
  const chapter = page.locator('.zr-chapter-body').first();
  await chapter.locator('[data-zr-block="1"]').selectText();
  const panel = page.getByRole('region', { name: '标注选中文字' });
  await panel.getByRole('button', { name: '绿色高亮' }).click();
  await panel.getByRole('button', { name: '写笔记' }).click();
  await panel.getByRole('textbox').fill('海边的时间');
  await panel.getByRole('button', { name: '保存标注' }).click();
  const mark = page.locator('[data-zr-mark="green"]').first();
  await expect(mark).toBeVisible();
  await page.reload();
  await expect(mark).toBeVisible();

  await page.keyboard.press('Control+f');
  const search = page.getByRole('searchbox', { name: '书内全文搜索' });
  await search.fill('旧照片');
  await search.press('Enter');
  await page.getByRole('dialog').getByRole('button').filter({ hasText: '旧照片' }).first().click();
  await expect(chapter).toContainText('旧照片');
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('z-reader:demo:v1')),
    { timeout: 12000 }).toContain('zr:v1:sec=1');
  await page.reload();
  await expect(chapter).toContainText('旧照片');
  await page.keyboard.press('t');
  await expect(page.getByRole('dialog', { name: '目录' })).toBeVisible();
  await expect(page.getByRole('button', { name: '朗读' })).toHaveCount(0);

  const other = await context.newPage();
  await other.goto(page.url());
  await expect(other.locator('.zr-chapter-body').first()).toContainText('慢邮局');
  await expect(other.locator('[data-zr-mark]')).toHaveCount(0);
  await other.close();
  await page.evaluate(() => {
    const key = 'z-reader:demo:v1';
    const old = JSON.parse(sessionStorage.getItem(key)!);
    sessionStorage.setItem(key, JSON.stringify({ ...old, day: '2000-01-01' }));
  });
  await page.reload();
  await expect(chapter).toContainText('慢邮局');
  await expect(mark).toHaveCount(0);
  expect(unexpected).toEqual([]);
});

for (const title of ['Paper Cities', '归航']) {
  test(`loads and zooms ${title} from static pages`, async ({ page }) => {
    await page.goto('./');
    await page.getByRole('button', { name: `阅读《${title}》` }).click();
    await expect(page.locator('[data-page-index="0"] img[data-loaded="true"]')).toBeVisible();
    await page.getByRole('button', { name: '放大页面' }).click();
    await expect(page.getByRole('toolbar', { name: '页面缩放' })).toContainText('125%');
  });
}

test('switches languages across the shelf and reader without translating book content', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('./');
  await page.getByRole('button', { name: '外观设置' }).click();
  await page.getByRole('menuitem', { name: 'English' }).click();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect(page.getByRole('heading', { name: 'My library' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.getByRole('button', { name: 'Read “潮汐来信”' }).click();
  await expect(page.locator('.zr-chapter-body').first()).toContainText('慢邮局');
  await page.keyboard.press('t');
  await expect(page.getByRole('dialog', { name: 'Contents' })).toBeVisible();
  await page.goto('./#/shelf');
  await page.getByRole('button', { name: 'Appearance settings' }).click();
  await page.getByRole('menuitem', { name: '简体中文' }).click();
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
  await expect(page.getByRole('heading', { name: '我的书库' })).toBeVisible();
});

test('opens the English demo and locates a passage across books', async ({ page }) => {
  await page.goto('./?lang=en');
  const filter = page.getByRole('searchbox', { name: 'Search by title or author' });
  await filter.fill('Field Notes');
  await expect(page.getByRole('article')).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Read “Field Notes”' })).toBeVisible();
  await filter.clear();
  await page.getByRole('button', { name: 'Search across books' }).click();
  const dialog = page.getByRole('dialog', { name: 'Search inside books' });
  const query = dialog.getByRole('searchbox', { name: 'Search all books' });
  await query.fill('damp wall');
  await query.press('Enter');
  await dialog.getByRole('button').filter({ hasText: 'damp wall' }).first().click();
  await expect(page.locator('.zr-chapter-body').first()).toContainText('Kneel by a damp wall');
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
});
