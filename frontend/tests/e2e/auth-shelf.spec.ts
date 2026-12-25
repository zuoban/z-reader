import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import {
  gotoStable, installBrowserStubs, mockAuthVerified, mockMutableShelfApis, mockPopulatedShelfApis,
} from './helpers/fixtures';

async function mockShelfData(page: Page) {
  await page.route(/\/api\/books(?:\?.*)?$/, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ books: [] }),
    });
  });

  await page.route('**/api/progress', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([]),
    });
  });

  await page.route('**/api/books/summary', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ total: 0, uncategorized: 0, categories: {} }),
    });
  });

  await page.route('**/api/categories', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([]),
    });
  });
}

test('finds books on mobile without changing the library resume target', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await installBrowserStubs(page, { authenticated: true });
  await mockAuthVerified(page);
  await mockPopulatedShelfApis(page);
  await gotoStable(page, '/shelf');

  const resume = page.getByRole('button', { name: /继续阅读：红楼梦/ });
  await expect(resume).toBeVisible();
  await page.getByRole('button', { name: '随笔', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: '共 1 本' })).toBeVisible();
  await expect(page.getByRole('button', { name: '阅读《三体》' })).toBeHidden();
  await expect(resume).toBeVisible();

  await page.getByRole('button', { name: '搜索书架' }).click();
  const search = page.getByRole('searchbox', { name: '搜索书名或作者' });
  await expect(search).toBeFocused();
  await search.fill('刘慈欣');
  await expect(page.getByRole('button', { name: '阅读《三体》' })).toBeVisible();
  await expect(page.getByRole('button', { name: '阅读《红楼梦》' })).toBeHidden();
  await expect(resume).toBeVisible();

  const sortedSearch = page.waitForRequest((request) => {
    const url = new URL(request.url());
    return url.pathname === '/api/books/search' && url.searchParams.get('sort') === 'title' &&
      url.searchParams.get('q') === '刘慈欣';
  });
  await page.getByRole('button', { name: /^书库排序/ }).click();
  await page.getByRole('menuitem', { name: '按书名' }).click();
  await sortedSearch;
  await expect(page.getByRole('button', { name: '阅读《三体》' })).toBeVisible();
  await search.press('Escape');
  await expect(page.getByRole('button', { name: '阅读《红楼梦》' })).toBeVisible();
});

test('redirects unauthenticated shelf visitors to login', async ({ page }) => {
  await page.route('**/api/auth/verify', async (route) => {
    await route.fulfill({
      status: 401,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'Unauthorized' }),
    });
  });

  await page.goto('/shelf');

  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByRole('heading', { name: '解锁书库' })).toBeVisible();
});

test('logs in and shows the empty shelf', async ({ page }) => {
  let authenticated = false;

  await page.route('**/api/auth/verify', async (route) => {
    if (!authenticated) {
      await route.fulfill({
        status: 401,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Unauthorized' }),
      });
      return;
    }

    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ valid: true, password_required: true }),
    });
  });
  await mockShelfData(page);

  await page.route('**/api/login', async (route) => {
    authenticated = true;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: {
        'Set-Cookie': 'z_reader_session=test-token; Path=/; Secure; HttpOnly; SameSite=Lax',
      },
      body: JSON.stringify({ valid: true, password_required: true }),
    });
  });

  await page.goto('/login');
  await expect(page.getByRole('textbox', { name: '用户名' })).toHaveCount(0);
  await page.getByLabel('访问密码').fill('secret123');
  await page.getByRole('button', { name: /进入/ }).click();

  await expect(page).toHaveURL(/\/shelf$/);
  await expect(page.getByText('书架还是空的')).toBeVisible();
  await expect(page.getByText('添加第一本书')).toBeVisible();
  await page.getByRole('button', { name: '账户与外观' }).click();
  await expect(page.getByRole('menuitem', { name: '退出登录' })).toBeVisible();
});

test('opens the shared shelf and its appearance menu on a narrow phone', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await page.route('**/api/auth/verify', route => route.fulfill({
    json: { valid: true, password_required: false },
  }));
  await mockShelfData(page);
  await page.goto('/shelf');
  await expect(page.getByText('书架还是空的')).toBeVisible();

  const header = page.getByRole('banner');
  const upload = page.getByRole('button', { name: '添加第一本书', exact: true });
  await expect(page.getByRole('button', { name: '上传书籍', exact: true })).toHaveCount(0);
  const appearanceMenu = header.getByRole('button', { name: '外观设置' });
  for (const action of [upload, appearanceMenu]) {
    await expect(action).toBeInViewport({ ratio: 1 });
    expect((await action.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  }
  await expect(header.getByRole('button', { name: '账户与外观' })).toHaveCount(0);

  await upload.focus();
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.keyboard.press('Enter'),
  ]);
  expect(chooser.isMultiple()).toBe(true);

  await appearanceMenu.click();
  await expect(page.getByRole('menuitem', { name: '退出登录' })).toHaveCount(0);
  await page.getByRole('menuitemradio', { name: '深色' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-reader-preset', 'dark');
  await appearanceMenu.click();
  await expect(page.getByRole('menuitemradio', { name: '深色' })).toHaveAttribute('aria-checked', 'true');
  await page.getByRole('menuitemradio', { name: '浅色' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-reader-preset', 'light');
});

test('reports mixed imports and retries only recoverable files on a narrow phone', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await installBrowserStubs(page, { authenticated: true, preset: 'dark' });
  await mockAuthVerified(page);
  const shelf = await mockMutableShelfApis(page);
  const existing = shelf.books[0];
  const requests: string[] = [];
  const release = Promise.withResolvers<void>();
  await page.route('**/api/books', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    const filename = route.request().postData()?.match(/filename="([^"]+)"/)?.[1] ?? '';
    requests.push(filename);
    if (filename === 'duplicate.epub') {
      return route.fulfill({ status: 409, json: { book: existing } });
    }
    if (filename === 'retry.epub' && requests.filter((name) => name === filename).length <= 3) {
      await release.promise;
      return route.fulfill({
        status: 503, headers: { 'Retry-After': '1' }, json: { error: '服务器暂时不可用' },
      });
    }
    const book = { ...existing, id: filename, title: filename, filename, cover_missing: true };
    shelf.books.push(book);
    return route.fulfill({ status: 201, json: book });
  });

  await gotoStable(page, '/shelf');
  await expect(page.getByRole('button', { name: '上传书籍', exact: true })).toBeVisible();
  const panel = page.getByRole('region', { name: '导入书籍' });
  try {
    await page.locator('input[type="file"]').setInputFiles(
      ['added.epub', 'duplicate.epub', 'retry.epub', 'empty.epub'].map((name) => ({
        name, mimeType: 'application/epub+zip', buffer: Buffer.from(name === 'empty.epub' ? '' : name),
      })),
    );
    const progress = panel.getByRole('progressbar', { name: '导入进度' });
    await expect(progress).toHaveAttribute('max', '4');
    await expect(progress).toHaveAttribute('value', '3');
    await expect(panel.getByRole('progressbar', { name: 'retry.epub 上传进度' })).toBeVisible();
    await expect(page.getByRole('button', { name: '上传书籍', exact: true })).toBeDisabled();
  } finally {
    release.resolve();
  }

  await expect(panel.getByRole('status')).toContainText('队列已暂停');
  await expect(panel.getByRole('status')).toHaveText('已添加 1 本 · 已在书库 1 本 · 未导入 2 个文件');
  await expect(panel.getByText('retry.epub', { exact: true })).toBeVisible();
  await expect(panel.getByText('服务器暂时不可用')).toBeVisible();
  await expect(panel.getByText('HTTP 503 · 已尝试 3 次')).toBeVisible();
  await expect(panel.getByText('文件为空，请选择有效的电子书文件')).toBeVisible();
  const retry = panel.getByRole('button', { name: '重试 1 个文件' });
  await expect(retry).toBeInViewport({ ratio: 1 });
  expect((await retry.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await retry.click();
  await expect(panel.getByRole('status')).toHaveText('已添加 2 本 · 已在书库 1 本 · 未导入 1 个文件');
  await expect(panel).toBeFocused();
  await expect(panel.getByText('retry.epub', { exact: true })).toHaveCount(0);
  expect(requests.sort()).toEqual(['added.epub', 'duplicate.epub', ...Array(4).fill('retry.epub')]);
  await expect(page.getByRole('button', { name: '阅读《retry.epub》' })).toBeVisible();
  await panel.getByRole('button', { name: '关闭导入结果' }).click();
  await expect(panel).toBeHidden();
});

test('cancels a mobile import without starting the rest of the batch', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await installBrowserStubs(page, { authenticated: true });
  await mockAuthVerified(page);
  await mockMutableShelfApis(page);
  const release = Promise.withResolvers<void>();
  const started: string[] = [];
  await page.route('**/api/books', async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    started.push(route.request().postData() ?? '');
    await release.promise;
    await route.abort();
  });
  await gotoStable(page, '/shelf');
  const panel = page.getByRole('region', { name: '导入书籍' });
  try {
    await page.locator('input[type="file"]').setInputFiles(
      ['a', 'b', 'c', 'queued'].map(name => ({
        name: name + '.epub', mimeType: 'application/epub+zip', buffer: Buffer.from(name),
      })),
    );
    await expect.poll(() => started.length).toBe(3);
    const cancel = panel.getByRole('button', { name: '取消上传' });
    await expect(cancel).toBeInViewport({ ratio: 1 });
    await cancel.click();
    await expect(panel.getByRole('status')).toHaveText('已停止上传');
    await expect(page.getByRole('button', { name: '上传书籍', exact: true })).toBeEnabled();
    expect(started.join('')).not.toContain('queued.epub');
  } finally {
    release.resolve();
  }
});
