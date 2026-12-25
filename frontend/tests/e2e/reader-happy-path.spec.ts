import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import {
  gotoStable,
  installBrowserStubs,
  mockReaderHappyPath,
} from './helpers/fixtures';

/**
 * Reader happy path against a minimal in-repo EPUB fixture.
 * API + file bytes are fully mocked (no live backend required).
 */
test.describe('reader happy path', () => {
  test.describe.configure({ timeout: 90_000 });

  test.use({
    viewport: { width: 1280, height: 800 },
    colorScheme: 'light',
  });

  async function waitForReaderReady(page: Page) {
    await expect(page.getByText('无法打开本书', { exact: true })).toHaveCount(0);
    // Book metadata comes from the opened EPUB package via foliate.
    await expect(page.getByRole('heading', { name: 'E2E Sample Book' })).toBeVisible({
      timeout: 45_000,
    });
    // Wait for the lazy reflow stage to finish mounting chapter content.
    await expect(page.locator('[data-zr-reader="reflow"] .zr-chapter-body').first()).toBeVisible({
      timeout: 45_000,
    });
    // Status bar is present whether compact or expanded.
    await expect(
      page
        .getByRole('button', { name: '展开操作栏' })
        .or(page.getByRole('button', { name: '收起顶部操作栏' }))
    ).toBeVisible({ timeout: 15_000 });
  }

  async function ensureToolbarVisible(page: Page) {
    const collapse = page.getByRole('button', { name: '收起顶部操作栏' });
    if (await collapse.isVisible().catch(() => false)) {
      return;
    }
    await page.getByRole('button', { name: '展开操作栏' }).click();
    await expect(page.getByRole('heading', { name: 'E2E Sample Book' })).toBeVisible();
  }

  test('starts immersive, reveals the toolbar on demand and remembers the choice', async ({
    page,
  }) => {
    await installBrowserStubs(page, { authenticated: true, readerChrome: 'default' });
    await mockReaderHappyPath(page);
    await gotoStable(page, '/read/book-1');
    await expect(page.locator('[data-zr-reader="reflow"] .zr-chapter-body').first()).toBeVisible({
      timeout: 45_000,
    });

    const expand = page.getByRole('button', { name: '展开操作栏' });
    await expect(expand).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('button', { name: '返回书库', exact: true })).toBeHidden();
    await expect(
      page.getByRole('status').filter({ hasText: '点击页面中部可显示操作栏' }),
    ).toBeVisible();

    await expand.click();
    await expect(page.getByRole('button', { name: '返回书库', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '收起顶部操作栏' })).toBeVisible();

    await page.reload();
    await expect(page.locator('[data-zr-reader="reflow"] .zr-chapter-body').first()).toBeVisible({
      timeout: 45_000,
    });
    await expect(page.getByRole('button', { name: '收起顶部操作栏' })).toBeVisible({
      timeout: 15_000,
    });
  });

  for (const preset of ['light', 'dark'] as const) {
    test(`keeps mobile TOC, search, and common preferences within reach in ${preset}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 320, height: 568 });
      await page.emulateMedia({ colorScheme: preset, reducedMotion: 'reduce' });
      await installBrowserStubs(page, { authenticated: true, preset });
      const { book } = await mockReaderHappyPath(page, 'book-1', {
        filename: 'long-title.epub',
        title: '移动端阅读时仍应看到书名与章节入口'.repeat(4),
      });
      await gotoStable(page, '/read/book-1');
      const title = page.getByRole('heading', { name: book.title, exact: true });
      const chapter = page.locator('[data-zr-reader="reflow"] .zr-chapter-body');
      const bookParagraph = chapter.locator('.isolated-book-rule');
      await expect(bookParagraph).toHaveCSS(
        'color', preset === 'dark' ? 'rgb(236, 239, 243)' : 'rgb(17, 24, 39)',
        { timeout: 45_000 },
      );
      await expect(title).toBeVisible();
      await expect(title).toHaveCSS('text-overflow', 'ellipsis');
      expect(await title.evaluate((element) => element.scrollWidth > element.clientWidth))
        .toBe(true);
      expect((await title.boundingBox())!.width).toBeGreaterThanOrEqual(120);

      const header = page.locator('header.reader-chrome');
      const toc = header.getByRole('button', { name: '目录', exact: true });
      const aa = header.getByRole('button', { name: '字号与排版', exact: true });
      const more = header.getByRole('button', { name: '更多阅读操作' });
      for (const control of [header.getByRole('button', { name: '返回书库' }), toc, aa, more]) {
        await expect(control).toBeInViewport({ ratio: 1 });
        const box = (await control.boundingBox())!;
        expect(box.width).toBeGreaterThanOrEqual(44);
        expect(box.height).toBeGreaterThanOrEqual(44);
      }

      await toc.press('Enter');
      const tocSheet = page.getByRole('dialog', { name: '目录', exact: true });
      await expect(tocSheet.locator('button:focus')).toHaveCount(1);
      await page.keyboard.press('Escape');
      await expect(toc).toBeFocused();
      await expect(tocSheet).toBeHidden();

      await more.press('Enter');
      const actions = page.getByRole('dialog', { name: '阅读操作' });
      await expect(actions.getByRole('button', { name: '目录', exact: true })).toHaveCount(0);
      await expect(actions.getByRole('button', { name: '字号与排版', exact: true })).toHaveCount(0);
      await expect(actions.getByRole('button', { name: '书内搜索', exact: true })).toBeFocused();
      await actions.getByRole('button', { name: '书内搜索', exact: true }).press('Enter');
      const searchSheet = page.getByRole('dialog', { name: '书内搜索' });
      await expect(searchSheet.getByRole('searchbox', { name: '书内全文搜索' })).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(more).toBeFocused();
      await expect(searchSheet).toBeHidden();

      await aa.press('Enter');

      const preferences = page.getByRole('dialog', { name: '阅读偏好' });
      const basic = preferences.getByRole('tabpanel', { name: '基础设置' });
      const size = basic.getByRole('slider', { name: '字号大小' });
      const flow = basic.getByRole('button', { name: '滚动模式' });
      const paper = basic.getByRole('button', { name: preset === 'dark' ? '夜读' : '净白' });
      await expect(paper).toHaveAttribute('aria-pressed', 'true');
      for (const control of [paper, size, flow]) {
        await expect(control).toBeInViewport({ ratio: 1 });
      }

      const preview = preferences.getByRole('region', { name: '阅读效果预览' });
      const passage = preview.getByText('文字应该安静地留在页面里。');
      await expect(passage).toBeVisible();
      await size.press('ArrowRight');
      await flow.click();
      await expect(flow).toHaveAttribute('aria-pressed', 'true');
      await expect(chapter).toHaveCSS('font-size', '18px');
      await expect(passage).toHaveCSS('font-size', '18px');
      await expect(passage).toBeInViewport();
      await preferences.getByRole('tab', { name: '版面' }).press('Enter');
      await expect(preferences.getByRole('tabpanel', { name: '版面设置' })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(aa).toBeFocused();
      await expect(preferences).toBeHidden();

      await page.keyboard.press('Enter');
      await expect(basic).toBeVisible();
      await expect(size).toHaveAttribute('aria-valuenow', '18');
    });
  }

  test('opens a book, shows chrome, and returns to the shelf', async ({ page }) => {
    await installBrowserStubs(page, { preset: 'light', authenticated: true });
    const mock = await mockReaderHappyPath(page, 'book-1');

    await gotoStable(page, '/read/book-1');
    await expect(page).toHaveURL(/\/read\/book-1/);
    await waitForReaderReady(page);
    expect(mock.fileHits).toBe(0);
    expect(mock.manifestHits).toBeGreaterThan(0);
    await expect.poll(() => page.locator('[data-zr-reader="reflow"]').evaluate((element) => ({
      hasShadowRoot: Boolean(element.shadowRoot),
      body: element.shadowRoot?.querySelector('.zr-chapter-body')?.textContent ?? '',
    }))).toEqual({
      hasShadowRoot: true,
      body: expect.stringContaining('Hello Z Reader.'),
    });

    const openedLink = await page.locator('[data-zr-reader="reflow"]').evaluate(async (element) => {
      const body = element.shadowRoot!.querySelector('.zr-chapter-body')!;
      const link = document.createElement('a');
      link.href = 'https://example.com/reading';
      body.append(link);
      const calls: string[][] = [];
      const originalOpen = window.open;
      window.open = (...args) => {
        calls.push(args.map(String));
        return null;
      };
      try {
        link.click();
        await Promise.resolve();
        return calls;
      } finally {
        window.open = originalOpen;
        link.remove();
      }
    });
    expect(openedLink).toEqual([['https://example.com/reading', '_blank', 'noopener,noreferrer']]);

    await ensureToolbarVisible(page);
    await expect(page.getByRole('button', { name: /目录/ }).first()).toBeVisible();

    // Desktop toolbar exposes TOC entry.
    await page.getByRole('button', { name: /目录/ }).first().click();
    await expect(page.getByRole('dialog').getByText('第一章 开篇')).toBeVisible({
      timeout: 10_000,
    });
    await page.keyboard.press('Escape');

    // Back control leaves the reader (title attribute on icon button).
    await ensureToolbarVisible(page);
    await page.getByTitle('返回书库').click();
    await expect(page).toHaveURL(/\/shelf/, { timeout: 15_000 });
    const shelfBackground = await page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue('--background').trim()
    );
    await expect(page.locator('meta[data-z-reader-theme-color]'))
      .toHaveAttribute('content', shelfBackground);
  });

  test('isolates book styles inside Shadow DOM and navigates internal chapter links', async ({ page }) => {
    await installBrowserStubs(page, { preset: 'light', authenticated: true });
    const mock = await mockReaderHappyPath(page, 'book-1');

    await gotoStable(page, '/read/book-1');
    await waitForReaderReady(page);
    expect(mock.fileHits).toBe(0);

    const styleIsolation = await page.locator('[data-zr-reader="reflow"]').evaluate((element) => {
      const outside = document.createElement('p');
      outside.className = 'isolated-book-rule';
      document.body.append(outside);
      const outsideSpacing = getComputedStyle(outside).letterSpacing;
      outside.remove();

      const inside = element.shadowRoot!.querySelector('.isolated-book-rule')!;
      const insideSpacing = getComputedStyle(inside).letterSpacing;
      return { insideSpacing, outsideSpacing };
    });
    expect(styleIsolation.insideSpacing).toBe('0.5px');
    expect(styleIsolation.outsideSpacing).not.toBe('0.5px');

    await page.locator('[data-zr-reader="reflow"]').evaluate((element) => {
      const link = element.shadowRoot!.querySelector('a[data-zr-href="zr:v1:sec=1"]') as HTMLElement;
      link.click();
    });

    await expect.poll(() =>
      page.locator('[data-zr-reader="reflow"]').evaluate(
        (element) => element.shadowRoot?.querySelector('.zr-chapter-body')?.textContent ?? '',
      ),
    ).toContain('样例书第二章');
    await expect(page).toHaveURL(/\/read\/book-1$/);
  });

  test('reconnects after opening the reader without a server connection', async ({ page }) => {
    await installBrowserStubs(page, { preset: 'light', authenticated: true });
    await mockReaderHappyPath(page, 'book-1');
    const authRoute = '**/api/auth/verify**';
    await page.route(authRoute, (route) => route.abort('internetdisconnected'));

    await gotoStable(page, '/read/book-1');
    await expect(page.getByText('当前处于离线状态，无法连接服务器加载本书')).toBeVisible();

    await page.unroute(authRoute);
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await waitForReaderReady(page);
  });

  test('keeps the other device’s progress when an offline edit is replayed', async ({ page }) => {
    await installBrowserStubs(page, { preset: 'light', authenticated: true });
    await mockReaderHappyPath(page, 'book-1');
    let serverProgress = {
      book_id: 'book-1',
      cfi: 'epubcfi(/6/2!/4/2/2)',
      percentage: 1,
      device_id: 'device-a',
      updated_at: '2026-01-20T08:00:00Z',
    };
    const rejectedVersions: Array<string | undefined> = [];
    await page.route('**/api/progress/book-1', async (route) => {
      if (route.request().method() === 'GET') {
        await route.fulfill({ json: serverProgress });
        return;
      }
      const body = route.request().postDataJSON() as {
        cfi: string;
        percentage: number;
        expected_updated_at?: string;
      };
      if (body.expected_updated_at && body.expected_updated_at !== serverProgress.updated_at) {
        rejectedVersions.push(body.expected_updated_at);
        await route.fulfill({ status: 409, json: { progress: serverProgress } });
        return;
      }
      serverProgress = { ...serverProgress, cfi: body.cfi, percentage: body.percentage };
      await route.fulfill({ json: serverProgress });
    });

    await gotoStable(page, '/read/book-1');
    await waitForReaderReady(page);
    await ensureToolbarVisible(page);

    const baseline = serverProgress;
    // Open the lazy TOC sheet while online so its module and CSS chunks load before going offline.
    await page.getByRole('button', { name: /目录/ }).first().click();
    const toc = page.getByRole('dialog', { name: '目录', exact: true });
    const nextChapter = toc.getByRole('button', { name: /^第二章 续篇/ });
    await expect(nextChapter).toBeVisible();
    await page.context().setOffline(true);
    await nextChapter.click();
    await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
    const offlineKey = 'z-reader-offline-progress:book-1';
    await expect.poll(() => page.evaluate(key => Boolean(localStorage.getItem(key)), offlineKey))
      .toBe(true);

    const otherDeviceProgress = {
      ...baseline,
      percentage: 2,
      device_id: 'device-b',
      updated_at: '2026-01-20T09:00:00Z',
    };
    serverProgress = otherDeviceProgress;
    await page.context().setOffline(false);

    await expect.poll(() => rejectedVersions).toContain(baseline.updated_at);
    const conflict = page.getByRole('button', { name: /进度冲突/ });
    for (const width of [1280, 320]) {
      await page.setViewportSize({ width, height: 720 });
      await expect(conflict).toBeInViewport({ ratio: 1 });
      const frame = (await page.locator('.reader-page-frame').boundingBox())!;
      expect((await conflict.boundingBox())!.y).toBeGreaterThanOrEqual(frame.y + frame.height - 1);
    }
    await conflict.click();
    const choice = page.getByRole('dialog', { name: '选择阅读进度' });
    await expect(choice.getByRole('button', { name: /保留本机位置/ })).toBeVisible();
    await expect.poll(() => page.evaluate(key => localStorage.getItem(key), offlineKey)).not.toBeNull();
    await choice.getByRole('button', { name: /使用服务器位置/ }).click();
    await expect(page.locator('.zr-chapter-body')).toContainText('Hello Z Reader.');
    await expect.poll(() => page.evaluate(key => localStorage.getItem(key), offlineKey)).toBeNull();
    expect(serverProgress).toEqual(otherDeviceProgress);
  });

  for (const width of [390, 1280]) {
    test(`centers the keyboard shortcuts dialog at ${width}px`, async ({ page }) => {
      const height = 720;
      await page.setViewportSize({ width, height });
      await installBrowserStubs(page, { preset: 'light', authenticated: true });
      await mockReaderHappyPath(page);
      await gotoStable(page, '/read/book-1');
      await waitForReaderReady(page);
      await ensureToolbarVisible(page);

      await page.getByRole('button', { name: '更多阅读操作' }).click();
      await page.getByRole('button', { name: '快捷键', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: '键盘快捷键' });
      await expect(dialog).toBeVisible();
      await expect(dialog.getByRole('button', { name: '关闭快捷键帮助' })).toBeFocused();
      await expect.poll(async () => {
        const box = await dialog.boundingBox();
        if (!box) return Infinity;
        return Math.max(
          Math.abs(box.x + box.width / 2 - width / 2),
          Math.abs(box.y + box.height / 2 - height / 2),
        );
      }).toBeLessThan(1);
      await expect(dialog.locator('..')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');

      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
      await expect(page).toHaveURL(/\/read\/book-1$/);
      await page.locator('#main-content').focus();
      await page.keyboard.press('?');
      await expect(dialog).toBeVisible();
      await page.mouse.click(4, 4);
      await expect(dialog).toBeHidden();
    });
  }

  test('turns pages with keyboard and can open the next chapter via TOC', async ({
    page,
  }) => {
    await installBrowserStubs(page, { preset: 'light', authenticated: true });
    await mockReaderHappyPath(page, 'book-1');

    await gotoStable(page, '/read/book-1');
    await waitForReaderReady(page);
    await ensureToolbarVisible(page);

    // Focus the page and advance with keyboard shortcuts used by the reader.
    await page.locator('.reader-page-surface').click({ position: { x: 40, y: 40 } });
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowRight');

    await ensureToolbarVisible(page);
    await page.getByRole('button', { name: /目录/ }).first().click();
    const toc = page.getByRole('dialog', { name: '目录', exact: true });
    const chapter = toc.getByRole('button', { name: /^第二章 续篇/ });
    await expect(chapter).toBeVisible({ timeout: 10_000 });
    await chapter.click();
    await expect(toc).toBeHidden();

    // After TOC jump, chrome still works and title remains.
    await expect(page.getByRole('heading', { name: 'E2E Sample Book' })).toBeVisible();
  });

  test('keeps page shortcuts out of toolbar buttons and settings sliders', async ({ page }) => {
    await installBrowserStubs(page, { preset: 'light', authenticated: true });
    await mockReaderHappyPath(page, 'book-1');
    await gotoStable(page, '/read/book-1');
    await waitForReaderReady(page);
    await ensureToolbarVisible(page);

    const reader = page.locator('[data-zr-reader="reflow"]');
    await reader.evaluate((element) => {
      const handle = (element as HTMLElement & {
        __zrHandle?: { prev?: () => Promise<void>; next?: () => Promise<void> };
      }).__zrHandle!;
      handle.prev = async () => { element.dataset.pageShortcut = 'prev'; };
      handle.next = async () => { element.dataset.pageShortcut = 'next'; };
      element.dataset.pageShortcut = 'none';
    });

    const toc = page.getByRole('button', { name: '目录', exact: true }).first();
    await toc.focus();
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Space');
    await expect(page.getByRole('dialog', { name: '目录', exact: true })).toBeVisible();
    await expect(reader).toHaveAttribute('data-page-shortcut', 'none');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: '目录', exact: true })).toBeHidden();

    await ensureToolbarVisible(page);
    await page.getByTitle('字号与排版').click();
    const fontSize = page.getByRole('tabpanel', { name: '基础设置' })
      .getByRole('slider', { name: '字号大小' });
    const initialSize = Number(await fontSize.getAttribute('aria-valuenow'));
    await fontSize.press('ArrowRight');
    await expect(fontSize).toHaveAttribute('aria-valuenow', String(initialSize + 1));
    await expect(reader).toHaveAttribute('data-page-shortcut', 'none');
    await page.keyboard.press('Escape');
    await expect(fontSize).toBeHidden();
    await expect(page.getByTitle('字号与排版')).toBeFocused();
    await expect(page).toHaveURL(/\/read\/book-1$/);

    await reader.evaluate((element) => {
      const body = element.shadowRoot?.querySelector('.zr-chapter-body') as HTMLElement | null;
      if (body) {
        body.tabIndex = -1;
        body.focus();
      }
    });
    await page.keyboard.press('ArrowRight');
    await expect(reader).toHaveAttribute('data-page-shortcut', 'next');
  });

  test('records progress saves while reading', async ({ page }) => {
    await installBrowserStubs(page, { preset: 'light', authenticated: true });
    const mock = await mockReaderHappyPath(page, 'book-1');

    await gotoStable(page, '/read/book-1');
    await waitForReaderReady(page);

    await page.locator('.reader-page-surface').click({ position: { x: 40, y: 40 } });
    for (let i = 0; i < 4; i += 1) {
      await page.keyboard.press('ArrowRight');
      await page.waitForTimeout(250);
    }

    // Debounced progress writer should eventually POST.
    await expect
      .poll(() => mock.progressSaves.length, { timeout: 20_000 })
      .toBeGreaterThan(0);

    const last = mock.progressSaves[mock.progressSaves.length - 1];
    expect(typeof last.cfi).toBe('string');
    expect(last.percentage).toBeGreaterThanOrEqual(0);
  });

  test('retries the first section in place and restores the saved chapter', async ({ page }) => {
    await installBrowserStubs(page, { preset: 'light', authenticated: true });
    await mockReaderHappyPath(page, 'book-1');
    await page.route('**/api/progress/book-1', async (route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      await route.fulfill({ json: {
        book_id: 'book-1', user_id: 'reader', cfi: 'zr:v1:sec=1&blk=1&off=0',
        percentage: 50, updated_at: '2026-01-20T08:00:00Z',
      } });
    });
    await page.route('**/api/books/book-1/sections/1', (route) =>
      route.fulfill({ status: 503, json: { error: '章节暂时不可用' } }), { times: 1 });

    await gotoStable(page, '/read/book-1');
    await expect(page.getByRole('alert').getByText('章节暂时不可用')).toBeVisible();
    await page.getByRole('button', { name: '重新加载' }).click();

    await expect(page).toHaveURL(/\/read\/book-1$/);
    await expect(page.getByText('无法打开本书', { exact: true })).toHaveCount(0);
    await expect(page.locator('.zr-chapter-body')).toContainText('样例书第二章');
  });

  for (const entry of ['search', 'bookmark'] as const) {
    test(`keeps ${entry} context after a failed jump and retries from the same location`, async ({ page }) => {
      await installBrowserStubs(page, { preset: 'light', authenticated: true });
      const mock = await mockReaderHappyPath(page, 'book-1');
      mock.bookmarks.push({
        id: 'target-bookmark', book_id: 'book-1', user_id: 'reader',
        cfi: 'zr:v1:sec=1', percentage: 50, chapter: '第二章 续篇',
        note: '待续读的段落', created_at: '2026-01-20T08:00:00Z',
      });
      let recover = false;
      let release!: () => void;
      const waiting = new Promise<void>((resolve) => { release = resolve; });
      await page.route('**/api/books/book-1/sections/1', async (route) => {
        if (recover) return route.fallback();
        await waiting;
        await route.fulfill({ status: 503, json: { error: '章节暂时不可用' } });
      });

      try {
        await gotoStable(page, '/read/book-1');
        await waitForReaderReady(page);
        const body = page.locator('.zr-chapter-body');
        await expect(body).toContainText('Hello Z Reader.');

        let drawer;
        let target;
        if (entry === 'search') {
          await ensureToolbarVisible(page);
          await page.getByRole('button', { name: '书内搜索' }).first().click();
          drawer = page.getByRole('dialog', { name: '书内搜索' });
          const input = drawer.getByRole('searchbox');
          await input.fill('样例书第二章');
          await input.press('Enter');
          target = drawer.getByRole('button', { name: /跳转到.*样例书第二章/ }).first();
        } else {
          await page.keyboard.press('b');
          drawer = page.getByRole('dialog', { name: '书签' });
          target = drawer.getByRole('button', { name: /打开书签：第二章 续篇/ });
        }
        await target.click();
        await expect(drawer.getByText('正在加载目标位置…')).toBeVisible();
        await expect(target).toBeDisabled();
        release();

        const retry = drawer.getByRole('button', { name: '重试跳转' });
        await expect(retry).toBeVisible();
        await expect(target).toBeEnabled();
        await expect(body).toContainText('Hello Z Reader.');
        recover = true;
        await retry.click();

        await expect(drawer).toBeHidden();
        await expect(body).toContainText('样例书第二章');
        await page.getByRole('button', { name: /^返回原位/ }).click();
        await expect(body).toContainText('Hello Z Reader.');
      } finally {
        release();
      }
    });
  }

  test('searches full book text and jumps to a matching passage', async ({ page }) => {
    await installBrowserStubs(page, { preset: 'light', authenticated: true });
    await mockReaderHappyPath(page, 'book-1');

    await gotoStable(page, '/read/book-1');
    await waitForReaderReady(page);
    await ensureToolbarVisible(page);

    await page.getByRole('button', { name: '书内搜索' }).first().click();
    const searchDialog = page.getByRole('dialog', { name: '书内搜索' });
    await expect(searchDialog).toBeVisible({ timeout: 10_000 });

    const input = searchDialog.getByRole('searchbox', { name: '书内全文搜索' });
    await input.fill('样例书第二章');
    await input.press('Enter');

    const resultButton = searchDialog
      .getByRole('button')
      .filter({ hasText: '样例书第二章' })
      .first();
    await expect(resultButton).toBeVisible({ timeout: 15_000 });
    await resultButton.click();

    await expect(searchDialog).toBeHidden();
    await expect(page.getByRole('heading', { name: 'E2E Sample Book' })).toBeVisible();
  });

  test('keeps passage notes through a chapter change, edits, export and reload', async ({ page }) => {
    await installBrowserStubs(page, { preset: 'dark', authenticated: true });
    const mock = await mockReaderHappyPath(page, 'book-1');
    await gotoStable(page, '/read/book-1');
    await waitForReaderReady(page);
    const chapter = page.locator('.zr-chapter-body');
    await chapter.locator('[data-zr-block="1"]').selectText();
    const panel = page.getByRole('region', { name: '标注选中文字' });
    await panel.getByRole('button', { name: '绿色高亮' }).click();
    await panel.getByRole('button', { name: '写笔记' }).click();
    await panel.getByRole('textbox').fill('回看这句话');
    await panel.getByRole('button', { name: '保存标注' }).click();
    const green = page.locator('[data-zr-mark="green"]').first();
    await expect(green).toBeVisible();
    expect(mock.bookmarks[0].quote).toContain('Hello Z Reader.');
    await page.locator('#main-content').press('ArrowRight');
    await expect(chapter).toContainText('样例书第二章');
    await expect(green).toHaveCount(0);
    await page.keyboard.press('b');
    const sheet = page.getByRole('dialog', { name: '书签' });
    await sheet.getByRole('button', { name: /^打开标注/ }).click();
    await expect(green).toBeVisible();
    await page.keyboard.press('b');
    await sheet.getByRole('button', { name: /^编辑标注/ }).click();
    await sheet.getByRole('button', { name: '下划线' }).click();
    await sheet.getByRole('button', { name: '保存', exact: true }).click();
    await expect(sheet.getByText('下划线', { exact: true })).toBeVisible();
    await sheet.getByRole('button', { name: '书签导出' }).click();
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      sheet.getByRole('menuitem', { name: '导出 Markdown' }).click(),
    ]);
    const text = await readFile(await download.path(), 'utf8');
    expect(text).toContain('Hello Z Reader.');
    expect(text).toContain('下划线');
    expect(text).toContain('回看这句话');
    await page.reload();
    const underline = page.locator('[data-zr-mark="underline"]').first();
    await expect(underline).toBeVisible();
    await page.keyboard.press('b');
    await sheet.getByRole('button', { name: /^删除标注/ }).click();
    await expect(underline).toHaveCount(0);
    await expect.poll(() => mock.bookmarks.length).toBe(0);
  });

  test('creates a bookmark, edits its note inline, and exports Markdown', async ({ page }) => {
    await installBrowserStubs(page, { preset: 'light', authenticated: true });
    const mock = await mockReaderHappyPath(page, 'book-1');

    await gotoStable(page, '/read/book-1');
    await waitForReaderReady(page);
    await ensureToolbarVisible(page);

    await page.getByRole('button', { name: '书签', exact: true }).first().click();
    const bookmarksDialog = page.getByRole('dialog', { name: '书签' });
    await expect(bookmarksDialog).toBeVisible({ timeout: 10_000 });

    await bookmarksDialog.getByRole('button', { name: '添加当前书签' }).click();
    await expect.poll(() => mock.bookmarks.length, { timeout: 10_000 }).toBe(1);

    const editButton = bookmarksDialog.getByRole('button', { name: /^编辑书签备注：/ }).first();
    await expect(editButton).toBeVisible();
    await editButton.click();

    const noteInput = bookmarksDialog.getByRole('textbox', { name: '书签备注' });
    await expect(noteInput).toBeVisible();
    await noteInput.fill('这一段的伏笔很精彩');
    await bookmarksDialog.getByRole('button', { name: '保存', exact: true }).click();

    await expect.poll(() => mock.bookmarkUpdates.length, { timeout: 10_000 }).toBe(1);
    expect(mock.bookmarkUpdates[0].note).toBe('这一段的伏笔很精彩');
    await expect(bookmarksDialog.getByText('这一段的伏笔很精彩')).toBeVisible();

    await bookmarksDialog.getByRole('button', { name: '书签导出' }).click();
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      bookmarksDialog.getByRole('menuitem', { name: '导出 Markdown' }).click(),
    ]);
    expect(download.suggestedFilename()).toContain('E2E Sample Book');
    expect(download.suggestedFilename()).toMatch(/\.md$/);

    const filePath = await download.path();
    expect(filePath).toBeTruthy();
    const content = await readFile(filePath!, 'utf8');
    expect(content).toContain('# E2E Sample Book');
    expect(content).toContain('> 这一段的伏笔很精彩');
  });

  test('tints reader chrome to harmonize with reading papers', async ({ page }) => {
    await installBrowserStubs(page, { preset: 'light', authenticated: true });
    await mockReaderHappyPath(page, 'book-1');
    await gotoStable(page, '/read/book-1');
    await waitForReaderReady(page);
    await page.keyboard.press('s');

    const toolbar = page.locator('header.reader-chrome');
    const lightToolbarBg = await toolbar.evaluate((el) => getComputedStyle(el).backgroundColor);
    const settings = page.getByRole('dialog', { name: '阅读偏好' });
    const chapter = page.locator('[data-zr-reader="reflow"] .zr-chapter-body');
    const observed = new Set<string>([lightToolbarBg]);
    for (const [label, paperColor] of [
      ['旧书', 'rgb(243, 234, 215)'],
      ['苔纸', 'rgb(230, 237, 225)'],
    ]) {
      await settings.getByRole('button', { name: label, exact: true }).click();
      await expect(chapter).toHaveCSS('background-color', paperColor);
      await expect
        .poll(() => toolbar.evaluate((el) => getComputedStyle(el).backgroundColor))
        .not.toBe(lightToolbarBg);
      const nextBg = await toolbar.evaluate((el) => getComputedStyle(el).backgroundColor);
      expect(observed.has(nextBg)).toBe(false);
      observed.add(nextBg);
    }
  });

  test('opens TOC, bookmarks, and theme settings via T/B/S keyboard shortcuts', async ({
    page,
  }) => {
    await installBrowserStubs(page, { preset: 'light', authenticated: true });
    await mockReaderHappyPath(page, 'book-1');

    await gotoStable(page, '/read/book-1');
    await waitForReaderReady(page);

    // T -> TOC sheet
    await page.keyboard.press('t');
    const tocDialog = page.getByRole('dialog', { name: '目录' });
    await expect(tocDialog).toBeVisible({ timeout: 10_000 });
    await page.keyboard.press('Escape');
    await expect(tocDialog).toBeHidden({ timeout: 10_000 });

    // B -> Bookmarks sheet
    await page.keyboard.press('b');
    const bookmarksDialog = page.getByRole('dialog', { name: '书签' });
    await expect(bookmarksDialog).toBeVisible({ timeout: 10_000 });
    await page.keyboard.press('Escape');
    await expect(bookmarksDialog).toBeHidden({ timeout: 10_000 });

    // S -> Theme settings drawer
    await page.keyboard.press('s');
    const themeDialog = page.getByRole('dialog', { name: '阅读偏好' });
    await expect(themeDialog).toBeVisible({ timeout: 10_000 });
    await page.keyboard.press('Escape');
    await expect(themeDialog).toBeHidden({ timeout: 10_000 });

    // ? -> Shortcuts dialog lists T/B/S
    await page.keyboard.press('?');
    const shortcutsDialog = page.getByRole('dialog', { name: '键盘快捷键' });
    await expect(shortcutsDialog).toBeVisible({ timeout: 10_000 });
    await expect(shortcutsDialog.getByText('目录')).toBeVisible();
    await expect(shortcutsDialog.getByText('书签', { exact: true })).toBeVisible();
    await expect(shortcutsDialog.getByText('排版与外观')).toBeVisible();
  });

  test('remembers jump origins and lets readers navigate and clear history after reopening', async ({ page }) => {
    await installBrowserStubs(page, { preset: 'dark', authenticated: true });
    await mockReaderHappyPath(page, 'book-1');
    await gotoStable(page, '/read/book-1');
    await waitForReaderReady(page);
    const body = page.locator('.zr-chapter-body');
    const openHistory = async () => {
      await ensureToolbarVisible(page);
      await page.getByRole('button', { name: '更多阅读操作' }).click();
      await page.getByRole('button', { name: '阅读历史' }).click();
      return page.getByRole('dialog', { name: '阅读历史' });
    };
    await body.getByText('跳转到第二章').click();
    await expect(body).toContainText('样例书第二章');
    await expect(page.getByRole('group', { name: '返回原位' })).toBeVisible();
    await page.reload();
    await waitForReaderReady(page);
    const history = await openHistory();
    await expect(history.getByRole('button', { name: /第一章/ })).toBeVisible();
    await history.getByRole('button', { name: /第一章/ }).click();
    await expect(body).toContainText('Hello Z Reader.');
    await openHistory();
    await history.getByRole('button', { name: '清空', exact: true }).click();
    await history.getByRole('button', { name: '确认清空' }).click();
    await expect(history.getByText('暂无阅读历史')).toBeVisible();
  });
  test('scrubs reading progress in TOC and jumps back to previous location', async ({ page }) => {
    await installBrowserStubs(page, { preset: 'light', authenticated: true });
    await mockReaderHappyPath(page, 'book-1');

    await gotoStable(page, '/read/book-1');
    await waitForReaderReady(page);

    await page.keyboard.press('t');
    const tocDialog = page.getByRole('dialog', { name: '目录' });
    await expect(tocDialog).toBeVisible({ timeout: 10_000 });

    const scrubber = tocDialog.getByRole('slider', { name: '跳转阅读进度' });
    await expect(scrubber).toBeVisible();
    const initialValue = Number(await scrubber.inputValue());

    await scrubber.fill('75');

    await expect
      .poll(async () => Number(await scrubber.inputValue()), { timeout: 10_000 })
      .toBeGreaterThan(initialValue + 10);

    const returnButton = tocDialog.getByRole('button', { name: /返回原位/ });
    await expect(returnButton).toBeVisible({ timeout: 10_000 });

    await returnButton.click();

    await expect(returnButton).toHaveCount(0, { timeout: 10_000 });
    await expect
      .poll(async () => Number(await scrubber.inputValue()), { timeout: 10_000 })
      .toBeLessThanOrEqual(initialValue + 5);
  });

  test('shows floating jump-back pill after search/TOC jump, returns to previous location, and dismisses cleanly', async ({
    page,
  }) => {
    await installBrowserStubs(page, { preset: 'light', authenticated: true });
    await mockReaderHappyPath(page, 'book-1');

    await gotoStable(page, '/read/book-1');
    await waitForReaderReady(page);
    await ensureToolbarVisible(page);

    const readVisibleBodyText = () =>
      page.locator('[data-zr-reader="reflow"]').evaluate(
        (element) => element.shadowRoot?.querySelector('.zr-chapter-body')?.textContent ?? '',
      );

    await expect.poll(readVisibleBodyText, { timeout: 15_000 }).toContain('Hello Z Reader.');

    // 1. Jump via in-book search -> floating pill appears outside drawers.
    await page.getByRole('button', { name: '书内搜索' }).first().click();
    const searchDialog = page.getByRole('dialog', { name: '书内搜索' });
    await expect(searchDialog).toBeVisible({ timeout: 10_000 });

    const input = searchDialog.getByRole('searchbox', { name: '书内全文搜索' });
    await input.fill('样例书第二章');
    await input.press('Enter');

    const resultButton = searchDialog
      .getByRole('button')
      .filter({ hasText: '样例书第二章' })
      .first();
    await expect(resultButton).toBeVisible({ timeout: 15_000 });
    await resultButton.click();

    await expect(searchDialog).toBeHidden({ timeout: 10_000 });
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect.poll(readVisibleBodyText, { timeout: 15_000 }).toContain('样例书第二章');

    const pillGroup = page.getByRole('group', { name: '返回原位' });
    const returnButton = page.getByRole('button', { name: /^返回原位/ });
    await expect(pillGroup).toBeVisible({ timeout: 10_000 });
    await expect(returnButton).toBeVisible();

    // 2. Clicking 返回原位 returns to the previous location and hides the pill.
    await returnButton.click();
    await expect(pillGroup).toHaveCount(0, { timeout: 10_000 });
    await expect(returnButton).toHaveCount(0);
    await expect.poll(readVisibleBodyText, { timeout: 15_000 }).toContain('Hello Z Reader.');

    // 3. Jump again via TOC and dismiss the pill cleanly with 忽略返回原位.
    await ensureToolbarVisible(page);
    await page.getByRole('button', { name: /目录/ }).first().click();
    const tocDialog = page.getByRole('dialog', { name: '目录', exact: true });
    await expect(tocDialog).toBeVisible({ timeout: 10_000 });
    await tocDialog.getByRole('button', { name: /^第二章 续篇/ }).click();
    await expect(tocDialog).toBeHidden({ timeout: 10_000 });

    await expect.poll(readVisibleBodyText, { timeout: 15_000 }).toContain('样例书第二章');
    await expect(pillGroup).toBeVisible({ timeout: 10_000 });

    const dismissButton = page.getByRole('button', { name: '忽略返回原位' });
    await expect(dismissButton).toBeVisible();
    await dismissButton.click();

    await expect(pillGroup).toHaveCount(0, { timeout: 10_000 });
    await expect(returnButton).toHaveCount(0);
    // Dismissing keeps the current jumped location.
    await expect.poll(readVisibleBodyText, { timeout: 10_000 }).toContain('样例书第二章');
  });

  test('paginated columns stay strictly clipped inside the page frame without next-page bleed across page turns', async ({
    page,
  }) => {
    await installBrowserStubs(page, { preset: 'light', authenticated: true });
    await mockReaderHappyPath(page, 'book-1');

    // Override section 0 with a long multi-page chapter containing text + code blocks.
    const longParagraphs = Array.from(
      { length: 40 },
      (_, idx) =>
        `<p data-zr-block="${idx + 1}">第 ${idx + 1} 段：依赖倒置原则的核心在于面向接口编程而不是面向实现编程，每个模块之间通过抽象契约解耦，从而显著降低并行开发带来的耦合风险与变更成本。</p>`,
    );
    longParagraphs.splice(
      14,
      0,
      '<pre data-zr-block="100"><code>public interface IDriver {\n  // 司机就应该会驾驶汽车\n  public void drive(ICar car);\n}</code></pre>',
    );
    const longHtml = `<h1 data-zr-block="0">第三章 依赖倒置原则</h1>${longParagraphs.join('')}`;

    await page.route('**/api/books/book-1/sections/0', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          index: 0,
          html: longHtml,
          css: '',
          block_count: longParagraphs.length + 1,
          char_count: longHtml.length,
        }),
      });
    });

    await gotoStable(page, '/read/book-1');
    await waitForReaderReady(page);

    // Wait until multi-page layout settles and has at least 4 pages.
    await expect
      .poll(
        () =>
          page.locator('[data-zr-reader="reflow"]').evaluate((el) => {
            const handle = (el as HTMLElement & { __zrHandle?: { renderer?: { pages?: number } } })
              .__zrHandle;
            return handle?.renderer?.pages ?? 0;
          }),
        { timeout: 15_000 },
      )
      .toBeGreaterThanOrEqual(4);

    // Turn forward to page 3 (index 2), where cumulative drift previously clipped left text
    // and exposed the next column on the right.
    await page.locator('#main-content').focus();
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(300);
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(350);

    const geometry = await page.locator('[data-zr-reader="reflow"]').evaluate((element) => {
      const shadow = element.shadowRoot!;
      const frame = shadow.querySelector('.zr-frame') as HTMLElement;
      const body = shadow.querySelector('.zr-chapter-body') as HTMLElement;
      const frameRect = frame.getBoundingClientRect();
      const bodyStyle = getComputedStyle(body);
      const blocks = Array.from(body.querySelectorAll('[data-zr-block]'));

      const visibleBlocks: Array<{ left: number; right: number }> = [];
      const nextColumnBlocks: Array<{ left: number; right: number }> = [];

      for (const block of blocks) {
        const rects = Array.from(block.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
        for (const r of rects) {
          // Intersects frame horizontally
          if (r.right > frameRect.left + 1 && r.left < frameRect.right - 1) {
            visibleBlocks.push({ left: r.left, right: r.right });
          } else if (r.left >= frameRect.right - 1) {
            nextColumnBlocks.push({ left: r.left, right: r.right });
          }
        }
      }

      const minVisibleLeft = Math.min(...visibleBlocks.map((b) => b.left));
      const maxVisibleRight = Math.max(...visibleBlocks.map((b) => b.right));
      const minNextColumnLeft = Math.min(...nextColumnBlocks.map((b) => b.left));

      const codeCard = shadow.querySelector('.zr-code-card') as HTMLElement | null;
      const codeLang = codeCard?.querySelector('.zr-code-lang')?.textContent?.trim() ?? null;
      const codeCopyBtn = codeCard?.querySelector('button.zr-code-copy') as HTMLButtonElement | null;
      const kwCount = codeCard?.querySelectorAll('.zr-tok-kw').length ?? 0;
      const cmtCount = codeCard?.querySelectorAll('.zr-tok-cmt').length ?? 0;

      return {
        paddingLeft: bodyStyle.paddingLeft,
        paddingRight: bodyStyle.paddingRight,
        frameLeft: frameRect.left,
        frameRight: frameRect.right,
        visibleCount: visibleBlocks.length,
        nextCount: nextColumnBlocks.length,
        leftClipPx: frameRect.left - minVisibleLeft,
        rightOverflowPx: maxVisibleRight - frameRect.right,
        nextColumnGapPx: minNextColumnLeft - frameRect.right,
        hasCodeCard: Boolean(codeCard),
        codeShort: codeCard?.dataset.zrCodeShort ?? null,
        codeLang,
        hasCopyButton: Boolean(codeCopyBtn),
        kwCount,
        cmtCount,
      };
    });

    expect(geometry.paddingLeft).toBe('0px');
    expect(geometry.paddingRight).toBe('0px');
    expect(geometry.visibleCount).toBeGreaterThan(0);
    expect(geometry.nextCount).toBeGreaterThan(0);
    // Current page content must not be clipped on either side.
    expect(geometry.leftClipPx).toBeLessThanOrEqual(1);
    expect(geometry.rightOverflowPx).toBeLessThanOrEqual(1);
    // Next page column must sit cleanly past the frame's right clip boundary (in the gap).
    expect(geometry.nextColumnGapPx).toBeGreaterThanOrEqual(24);
    // Code block is enhanced with GitHub/VitePress card, detected JAVA header, and syntax tokens.
    expect(geometry.hasCodeCard).toBe(true);
    expect(geometry.codeShort).toBe('true');
    expect(geometry.codeLang).toBe('JAVA');
    expect(geometry.hasCopyButton).toBe(true);
    expect(geometry.kwCount).toBeGreaterThan(0);
    expect(geometry.cmtCount).toBeGreaterThan(0);

    // Clicking the code copy button must copy code without turning the page.
    const pageBeforeCopy = await page.locator('[data-zr-reader="reflow"]').evaluate((el) => {
      const handle = (el as HTMLElement & { __zrHandle?: { renderer?: { page?: number } } })
        .__zrHandle;
      return handle?.renderer?.page ?? 0;
    });
    const copiedState = await page.locator('[data-zr-reader="reflow"]').evaluate(async (el) => {
      let copiedText = '';
      Object.defineProperty(navigator, 'clipboard', {
        value: {
          writeText: async (text: string) => {
            copiedText = text;
          },
        },
        configurable: true,
      });
      const copyBtn = el.shadowRoot!.querySelector('button.zr-code-copy') as HTMLButtonElement;
      copyBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 60));
      return {
        copiedText,
        copiedAttr: copyBtn.dataset.copied ?? null,
        labelText: copyBtn.textContent?.trim() ?? '',
      };
    });
    const pageAfterCopy = await page.locator('[data-zr-reader="reflow"]').evaluate((el) => {
      const handle = (el as HTMLElement & { __zrHandle?: { renderer?: { page?: number } } })
        .__zrHandle;
      return handle?.renderer?.page ?? 0;
    });

    expect(copiedState.copiedText).toContain('public interface IDriver');
    expect(copiedState.copiedAttr).toBe('true');
    expect(copiedState.labelText).toContain('已复制');
    expect(pageAfterCopy).toBe(pageBeforeCopy);
  });
});
