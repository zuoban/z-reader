import { expect, test } from '@playwright/test';
import {
  gotoStable,
  installBrowserStubs,
  mockPaginatedShelfApis,
  mockReaderHappyPath,
} from './helpers/fixtures';

/**
 * Navigation bridge: shelf book card → reader open → back to shelf.
 * Reuses the sample EPUB happy-path mock so no live backend is required.
 */
test.describe('shelf to reader', () => {
  test.describe.configure({ timeout: 90_000 });

  test.use({
    viewport: { width: 1280, height: 800 },
    colorScheme: 'light',
  });

  test('opens a book from the shelf and returns via the reader chrome', async ({
    page,
  }) => {
    await installBrowserStubs(page, { preset: 'light', authenticated: true });
    const mock = await mockReaderHappyPath(page, 'book-1');

    await gotoStable(page, '/shelf');
    await expect(page.getByRole('heading', { name: '我的书库' })).toBeVisible({
      timeout: 15_000,
    });
    await expect(
      page.getByRole('button', { name: '阅读《E2E Sample Book》' })
    ).toBeVisible({ timeout: 15_000 });

    await page.getByRole('button', { name: '阅读《E2E Sample Book》' }).click();

    await expect(page).toHaveURL(/\/read\/book-1/, { timeout: 15_000 });
    await expect(page.getByText('无法打开本书', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'E2E Sample Book' })).toBeVisible({
      timeout: 45_000,
    });
    await expect.poll(() => mock.manifestHits).toBeGreaterThan(0);
    expect(mock.fileHits).toBe(0);

    const back = page.getByTitle('返回书库');
    const expand = page.getByRole('button', { name: '展开操作栏' });
    await expect(back.or(expand).first()).toBeVisible();
    if (await expand.isVisible()) {
      await expand.click();
    }

    await back.click();
    await expect(page).toHaveURL(/\/shelf/, { timeout: 15_000 });
    await expect(
      page.getByRole('button', { name: '阅读《E2E Sample Book》' })
    ).toBeVisible({ timeout: 15_000 });
  });

  test('shelf card navigation lands on the correct book id', async ({ page }) => {
    await installBrowserStubs(page, { preset: 'light', authenticated: true });
    await mockReaderHappyPath(page, 'book-42');

    await gotoStable(page, '/shelf');
    await expect(
      page.getByRole('button', { name: '阅读《E2E Sample Book》' })
    ).toBeVisible({ timeout: 15_000 });

    await page.getByRole('button', { name: '阅读《E2E Sample Book》' }).click();
    await expect(page).toHaveURL(/\/read\/book-42/, { timeout: 15_000 });
    await expect(page.getByRole('heading', { name: 'E2E Sample Book' })).toBeVisible({
      timeout: 45_000,
    });
  });

  for (const layout of ['grid', 'list'] as const) {
    test(`restores the filtered second page in ${layout} view`, async ({ page }) => {
      await installBrowserStubs(page, { authenticated: true });
      await mockReaderHappyPath(page, 'book-76', { filename: 'sample.epub', title: '测试图书 76' });
      const shelf = await mockPaginatedShelfApis(page, { total: 240, chunkSize: 24 });
      await gotoStable(page, '/shelf');
      await page.getByRole('searchbox').fill('测试图书');
      await page.getByRole('button', { name: /^书库排序/ }).click();
      await page.getByRole('menuitem', { name: '按书名' }).click();
      await page.getByRole('button', { name: '科幻', exact: true }).click();
      const filteredURL = new URL(page.url());
      expect(Object.fromEntries(filteredURL.searchParams)).toEqual({
        q: '测试图书', sort: 'title', category: '科幻',
      });
      // Reopening the URL must initialize the filters before fetching the first page.
      await page.reload();
      await expect(page.getByRole('button', { name: '科幻', exact: true })).toHaveAttribute('aria-pressed', 'true');
      await expect(page.getByRole('searchbox')).toHaveValue('测试图书');
      await expect(page.getByRole('button', { name: '书库排序：按书名' })).toBeVisible();
      if (layout === 'list') {
        await page.getByRole('button', { name: '列表视图' }).click();
      }

      const card = (id: number) => page.locator(`[data-shelf-item="book-${id}"]`);
      // Book 76 is the 26th match. Enter page two through the normal scroll sentinel.
      await page.locator('[data-row-count]').evaluate(grid => {
        const row = Math.floor(25 / Number(grid.getAttribute('data-column-count')));
        const rect = grid.getBoundingClientRect();
        const height = rect.height / Number(grid.getAttribute('data-row-count'));
        window.scrollTo(0, window.scrollY + rect.top + row * height - window.innerHeight / 2);
      });
      await card(76).evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
      const open = card(76).getByRole('button', { name: '阅读《测试图书 76》', exact: true });
      await expect(open).toBeVisible();
      // Do not hover via click({ trial: true }) here: the card's 180ms translateY(-2px) hover
      // transition can trip Playwright's stability retry scroll (block: end/start -> 208/205px shift)
      // after `top` is recorded and before click fires rememberShelfPosition().
      const top = await card(76).evaluate(el => el.getBoundingClientRect().top);
      await open.click();
      await expect(page).toHaveURL(/\/read\/book-76$/);
      await expect(page.locator('[data-zr-reader="reflow"] .zr-chapter-body').first()).toBeVisible();
      const beforeReturn = shelf.listCursors.length;

      if (layout === 'grid') {
        // A different column count rules out simply restoring window.scrollY.
        await page.setViewportSize({ width: 800, height: 800 });
        const back = page.getByTitle('返回书库');
        const expand = page.getByRole('button', { name: '展开操作栏' });
        await expect(back.or(expand).first()).toBeVisible();
        if (await expand.isVisible()) await expand.click();
        await back.click();
      } else {
        // The anchor was deleted while reading; use the nearest surviving row.
        shelf.books.splice(shelf.books.findIndex(book => book.id === 'book-76'), 1);
        await page.goBack();
      }

      await expect(page).toHaveURL(filteredURL.href);
      const restored = card(layout === 'grid' ? 76 : 79);
      if (layout === 'list') await expect(card(76)).toHaveCount(0);
      await expect(restored).toBeInViewport();
      await expect.poll(async () => Math.abs(
        await restored.evaluate(el => el.getBoundingClientRect().top) - top,
      )).toBeLessThan(5);
      expect(shelf.listCursors.slice(beforeReturn)).not.toContain('72');
    });
  }

  test('returns to book 500 with at most three list requests', async ({ page }) => {
    await installBrowserStubs(page, { authenticated: true });
    await mockReaderHappyPath(page, 'book-500');
    const shelf = await mockPaginatedShelfApis(page, { total: 600 });
    await gotoStable(page, '/shelf?sort=title');
    await page.getByRole('button', { name: '列表视图' }).click();
    const list = page.locator('[data-shelf-grid="virtual-list"]');
    for (let count = 50; count < 550; count += 50) {
      await expect.poll(async () => Number(await list.getAttribute('data-row-count')))
        .toBeGreaterThanOrEqual(count);
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    }
    await expect(list).toHaveAttribute('data-row-count', '550');
    await list.evaluate(el => {
      const height = el.getBoundingClientRect().height / 550;
      window.scrollBy(0, el.getBoundingClientRect().top + 499 * height - innerHeight / 2);
    });
    const card = list.locator('[data-shelf-item="book-500"]');
    const open = card.getByRole('button', { name: '阅读《测试图书 500》' });
    await open.click({ trial: true });
    const top = await card.evaluate(el => el.getBoundingClientRect().top);
    await open.click();
    await expect(page.locator('[data-zr-reader="reflow"] .zr-chapter-body').first()).toBeVisible();
    const before = shelf.listCursors.length;
    shelf.books[499].title = '修订版 500';
    await page.evaluate(() => {
      const win = window as unknown as {
        __sawTopRowDuringReturn?: boolean;
        __returnTopRowObserver?: MutationObserver;
      };
      win.__sawTopRowDuringReturn = false;
      win.__returnTopRowObserver?.disconnect();
      win.__returnTopRowObserver = new MutationObserver(() => {
        if (document.querySelector('[data-shelf-item="book-1"]')) {
          win.__sawTopRowDuringReturn = true;
        }
      });
      win.__returnTopRowObserver.observe(document.body, { childList: true, subtree: true });
    });
    await page.goBack();
    await expect(card.getByRole('button', { name: '阅读《修订版 500》' })).toBeInViewport();
    await expect.poll(async () => Math.abs(
      await card.evaluate(el => el.getBoundingClientRect().top) - top,
    )).toBeLessThan(5);
    const sawTopRowDuringReturn = await page.evaluate(() => {
      const win = window as unknown as {
        __sawTopRowDuringReturn?: boolean;
        __returnTopRowObserver?: MutationObserver;
      };
      win.__returnTopRowObserver?.disconnect();
      return Boolean(win.__sawTopRowDuringReturn);
    });
    expect(sawTopRowDuringReturn).toBe(false);
    expect(shelf.listCursors.length - before).toBeLessThanOrEqual(3);
  });

  test('keeps the previous neighbours visible when reading moves a book to the front', async ({ page }) => {
    await installBrowserStubs(page, { authenticated: true });
    await mockReaderHappyPath(page, 'book-20');
    const shelf = await mockPaginatedShelfApis(page, { total: 45 });
    await gotoStable(page, '/shelf');
    await page.getByRole('button', { name: '列表视图' }).click();
    const list = page.locator('[data-shelf-grid="virtual-list"]');
    await list.evaluate(el => {
      const rect = el.getBoundingClientRect();
      window.scrollBy(0, rect.top + 19 * rect.height / Number(el.getAttribute('data-row-count')));
    });
    const open = page.getByRole('button', { name: '阅读《测试图书 20》' });
    await open.click({ trial: true });
    const neighbour = await list.locator('[data-shelf-item]').evaluateAll(items => {
      const item = items.find(el => {
        const rect = el.getBoundingClientRect();
        return el.getAttribute('data-shelf-item') !== 'book-20' && rect.bottom > 0 && rect.top < innerHeight;
      })!;
      return { id: item.getAttribute('data-shelf-item'), top: item.getBoundingClientRect().top };
    });
    await open.click();
    await expect(page.locator('[data-zr-reader="reflow"] .zr-chapter-body').first()).toBeVisible();
    shelf.books.unshift(...shelf.books.splice(19, 1));
    await page.goBack();
    const row = list.locator(`[data-shelf-item="${neighbour.id}"]`);
    await expect(row).toBeInViewport();
    await expect.poll(async () => Math.abs(
      await row.evaluate(el => el.getBoundingClientRect().top) - neighbour.top,
    )).toBeLessThan(5);
  });

  test('returns a directly opened reader to an unfiltered shelf', async ({ page }) => {
    await installBrowserStubs(page, { authenticated: true });
    await mockReaderHappyPath(page);
    await gotoStable(page, '/read/book-1');
    const back = page.getByTitle('返回书库');
    const expand = page.getByRole('button', { name: '展开操作栏' });
    await expect(back.or(expand).first()).toBeVisible();
    if (await expand.isVisible()) await expand.click();
    await back.click();
    await expect(page).toHaveURL(/\/shelf$/);
    await expect(page.getByRole('button', { name: '全部', exact: true })).toHaveAttribute('aria-pressed', 'true');
  });
});
