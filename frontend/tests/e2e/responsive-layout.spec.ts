import { expect, test } from '@playwright/test';
import {
  gotoStable,
  installBrowserStubs,
  mockAuthVerified,
  mockMutableShelfApis,
  mockPopulatedShelfApis,
  mockReaderHappyPath,
} from './helpers/fixtures';

test.describe('responsive reading and shelf controls', () => {
  test.describe.configure({ timeout: 60_000 });

  for (const width of [320, 375, 390]) {
    test(`batch actions fit at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      await installBrowserStubs(page, { authenticated: true });
      await mockAuthVerified(page);
      await mockPopulatedShelfApis(page);
      await gotoStable(page, '/shelf');
      await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
      const upload = page.getByRole('button', { name: '上传书籍', exact: true });
      await expect(upload).toBeInViewport({ ratio: 1 });
      await expect(page.getByRole('banner').getByRole('button', { name: '上传书籍' })).toHaveCount(1);
      const uploadBox = (await upload.boundingBox())!;
      expect(uploadBox.height).toBeGreaterThanOrEqual(44);
      expect(uploadBox.width).toBeGreaterThanOrEqual(44);
      const resume = page.getByRole('button', { name: '继续阅读：红楼梦（43%）', exact: true });
      await expect(resume).toBeInViewport({ ratio: 1 });
      expect(uploadBox.y + uploadBox.height).toBeLessThan((await resume.boundingBox())!.y);
      expect((await resume.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      const firstCover = page.locator('.shelf-book-cover').first();
      await expect(firstCover).toBeInViewport({ ratio: 1 });
      expect((await firstCover.boundingBox())!.y).toBeLessThan(340);
      const category = page.getByRole('group', { name: '书籍分类筛选' });
      await expect(page.getByRole('combobox', { name: '阅读状态' })).toHaveCount(0);
      const organize = page.getByRole('button', { name: '更多书库操作' });
      await expect(organize).toBeInViewport({ ratio: 1 });
      await expect(organize).toContainText('管理');
      const categoryBox = (await category.boundingBox())!;
      const organizeBox = (await organize.boundingBox())!;
      expect(categoryBox.y + categoryBox.height).toBeLessThanOrEqual(organizeBox.y + 1);
      expect(organizeBox.height).toBeGreaterThanOrEqual(44);
      const lastCategory = category.getByRole('button', { name: '随笔', exact: true });
      await lastCategory.focus();
      await expect(lastCategory).toBeFocused();
      await expect(lastCategory).toBeInViewport({ ratio: 0.98 });
      await organize.focus();
      await expect(organize).toBeFocused();
      await page.keyboard.press('Enter');
      await page.getByRole('menuitem', { name: '批量操作', exact: true }).click();
      await expect(organize).toBeInViewport({ ratio: 1 });
      await page.getByRole('button', { name: '选择《红楼梦》', exact: true }).click();

      const label = page.getByText('已选中', { exact: true });
      await expect(label).toBeVisible();
      const labelBox = await label.boundingBox();
      expect(labelBox!.height).toBeLessThanOrEqual(20);
      await expect(label.locator('..')).toContainText('1');

      const batchBar = page.getByRole('region', { name: '书籍批量操作' });
      await expect(batchBar).toBeInViewport({ ratio: 1 });
      expect((await batchBar.boundingBox())!.height).toBeLessThanOrEqual(120);

      for (const name of ['全选', '批量分类', '重刷元数据', '批量删除', '退出选择']) {
        const action = page.getByRole('button', { name, exact: true });
        await expect(action).toBeVisible();
        const box = await action.boundingBox();
        expect(box!.x).toBeGreaterThanOrEqual(0);
        expect(box!.x + box!.width).toBeLessThanOrEqual(width);
        expect(box!.height).toBeGreaterThanOrEqual(44);
        const fits = await action.evaluate((el) => el.scrollWidth <= el.clientWidth);
        expect(fits).toBe(true);
      }

      await page.setViewportSize({ width, height: 500 });
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      const scrollToTop = page.getByRole('button', { name: '回到顶部', exact: true });
      await expect(scrollToTop).toBeInViewport({ ratio: 1 });
      const lastBook = page.getByRole('button', { name: '选择《夜航西飞》', exact: true });
      const batchBarTop = (await batchBar.boundingBox())!.y;
      const scrollToTopBox = (await scrollToTop.boundingBox())!;
      const lastBookBox = (await lastBook.boundingBox())!;
      expect(scrollToTopBox.y + scrollToTopBox.height).toBeLessThan(batchBarTop);
      expect(lastBookBox.y + lastBookBox.height).toBeLessThan(batchBarTop);

      await page.getByRole('button', { name: '退出选择', exact: true }).click();
      await expect(label).toHaveCount(0);
    });
  }

  test('reader image and zoom controls fit at 320px with a long caption', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await installBrowserStubs(page, { authenticated: true });
    await mockReaderHappyPath(page);
    const caption = '第一章插图，说明文字过长时也应为图片和缩放控件留出独立空间。'.repeat(3);
    await page.route('**/api/books/book-1/sections/0', (route) =>
      route.fulfill({
        json: {
          index: 0,
          html: `<p data-zr-block="0"><img src="/icons/icon-512.png" alt="${caption}"></p>`,
          css: '',
          block_count: 1,
          char_count: 0,
        },
      }),
    );
    await gotoStable(page, '/read/book-1');
    await page.getByRole('img', { name: caption }).click();

    const dialog = page.getByRole('dialog', { name: '图片预览' });
    const image = dialog.getByRole('img', { name: caption });
    await expect(image).toBeVisible();
    await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth))
      .toBeGreaterThan(0);
    const close = dialog.getByRole('button', { name: '关闭图片预览' });
    const controls = dialog.getByRole('group', { name: '图片缩放控制' });
    const captionText = dialog.getByText(caption, { exact: true });
    await expect(controls).toBeInViewport({ ratio: 1 });
    await expect(captionText).toBeInViewport({ ratio: 1 });

    const closeBox = (await close.boundingBox())!;
    const imageBox = (await image.boundingBox())!;
    const captionBox = (await captionText.boundingBox())!;
    expect(closeBox.y + closeBox.height).toBeLessThanOrEqual(imageBox.y);
    expect(imageBox.y + imageBox.height).toBeLessThan(captionBox.y);
    expect(captionBox.height).toBe(40);

    for (const control of await controls.getByRole('button').all()) {
      const { width, height } = (await control.boundingBox())!;
      expect(width).toBeGreaterThanOrEqual(44);
      expect(height).toBeGreaterThanOrEqual(44);
    }

    await controls.getByRole('button', { name: '放大图片' }).click();
    await controls.getByRole('button', { name: '重置缩放（当前 150%）' }).click();
    await expect(controls.getByRole('button', { name: '当前 100%' })).toBeDisabled();
    await close.click();
    await expect(dialog).toBeHidden();
  });

  for (const width of [320, 390, 640, 768, 1023]) {
    test(`reader keeps the back and menu controls with a long title at ${width}px`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await installBrowserStubs(page, { authenticated: true });
      const { book } = await mockReaderHappyPath(page, 'book-1', {
        filename: 'long-title.epub',
        title: 'Go语言精进之路：从新手到高手的编程思想、方法和技巧'.repeat(3),
      });
      await gotoStable(page, '/read/book-1');
      const title = page.getByRole('heading', { name: book.title, exact: true });
      await expect(title).toBeVisible({ timeout: 30_000 });
      const toolbarBox = await page.locator('header.reader-chrome').boundingBox();
      const contentBox = await page.locator('.reader-page-frame').boundingBox();
      expect(contentBox!.y).toBeGreaterThanOrEqual(toolbarBox!.y + toolbarBox!.height);
      const back = page.getByRole('button', { name: '返回书库', exact: true });
      const search = page.getByRole('button', { name: '书内搜索', exact: true });
      const toc = page.locator('header.reader-chrome').getByRole('button', { name: '目录', exact: true });
      const aa = page.locator('header.reader-chrome').getByRole('button', { name: '字号与排版', exact: true });
      const more = page.getByRole('button', { name: '更多阅读操作', exact: true });
      const directControls = width < 640 ? [toc, aa] : [search, toc, aa];
      for (const control of directControls) {
        await expect(control).toBeInViewport({ ratio: 1 });
        expect((await control.boundingBox())!.width).toBeGreaterThanOrEqual(44);
      }
      await expect(back).toBeInViewport({ ratio: 1 });
      await expect(more).toBeInViewport({ ratio: 1 });
      await expect(title).toHaveCSS('text-overflow', 'ellipsis');
      expect(await title.evaluate((element) => element.scrollWidth > element.clientWidth))
        .toBe(true);
      const titleBox = await title.boundingBox();
      const firstRightControlBox = (await (width < 640 ? toc : search).boundingBox())!;
      expect(titleBox!.width).toBeGreaterThanOrEqual(120);
      expect(titleBox!.x + titleBox!.width).toBeLessThanOrEqual(firstRightControlBox.x);
      await more.click();
      const actions = page.getByRole('dialog', { name: '阅读操作' });
      await expect(actions.getByRole('button', { name: '目录', exact: true })).toHaveCount(0);
      await expect(actions.getByRole('button', { name: '字号与排版', exact: true })).toHaveCount(0);
      if (width < 640) {
        await expect(actions.getByRole('button', { name: '书内搜索', exact: true })).toBeVisible();
      } else {
        await expect(actions.getByRole('button', { name: '书内搜索', exact: true })).toHaveCount(0);
      }
      await page.keyboard.press('Escape');
      await aa.click();
      const preferences = page.getByRole('dialog', { name: '阅读偏好' });
      await expect(preferences).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(preferences).toBeHidden();
      await expect(aa).toBeFocused();

      const collapse = page.getByRole('button', { name: '收起顶部操作栏' });
      await collapse.press('Enter');
      const expand = page.getByRole('button', { name: '展开操作栏' });
      await expect(expand).toBeFocused();
      await expect(expand).toBeInViewport({ ratio: 1 });
      const expandBox = (await expand.boundingBox())!;
      expect(expandBox.height).toBeGreaterThanOrEqual(44);
      expect(expandBox.width).toBeGreaterThanOrEqual(44);
      await page.keyboard.press('Enter');
      await expect(collapse).toBeFocused();
      await expect(back).toBeVisible();
    });
  }

  for (const width of [390, 818, 1023]) {
    test(`reader menu icons align before and after loading read-aloud at ${width}px`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 923 });
      await installBrowserStubs(page, { authenticated: true });
      await mockReaderHappyPath(page);
      await gotoStable(page, '/read/book-1');
      await expect(page.getByRole('heading', { name: 'E2E Sample Book' })).toBeVisible();

      const more = page.getByRole('button', { name: '更多阅读操作', exact: true });
      await more.click();
      const actions = page.getByRole('dialog', { name: '阅读操作' });

      async function expectAlignedMenu() {
        const buttons = actions.getByRole('button');
        await expect(buttons).toHaveText([
          ...(width < 640 ? ['书内搜索'] : []),
          '书签', '添加书签', '朗读', '阅读历史', '全屏', '快捷键',
        ]);
        const geometry = await buttons.evaluateAll((elements) => elements.map((button) => {
          const row = button.getBoundingClientRect();
          const icon = button.firstElementChild!.getBoundingClientRect();
          const label = button.lastElementChild!.getBoundingClientRect();
          return {
            iconLeft: icon.x,
            iconWidth: icon.width,
            labelLeft: label.x,
            rowHeight: row.height,
            centerOffset: icon.y + icon.height / 2 - (row.y + row.height / 2),
          };
        }));
        for (const item of geometry) {
          expect(item.iconLeft).toBeCloseTo(geometry[0].iconLeft, 1);
          expect(item.iconWidth).toBeCloseTo(geometry[0].iconWidth, 1);
          expect(item.labelLeft).toBeCloseTo(geometry[0].labelLeft, 1);
          expect(item.rowHeight).toBeCloseTo(geometry[0].rowHeight, 1);
          expect(item.rowHeight).toBeGreaterThanOrEqual(44);
          expect(item.centerOffset).toBeCloseTo(0, 1);
        }
      }

      await expectAlignedMenu();
      await actions.getByRole('button', { name: '朗读控制', exact: true }).click();
      await page.getByRole('button', { name: '关闭朗读控制', exact: true }).click();
      if (!await actions.isVisible()) await more.click();
      await expectAlignedMenu();
    });
  }

  test('read-aloud controls stay visible while preferences scroll on compact screens', async ({ page }) => {
    await page.setViewportSize({ width: 812, height: 375 });
    await installBrowserStubs(page, { authenticated: true, preset: 'dark' });
    await mockReaderHappyPath(page);
    await gotoStable(page, '/read/book-1');

    await page.getByRole('button', { name: '更多阅读操作' }).click();
    await page.getByRole('dialog', { name: '阅读操作' })
      .getByRole('button', { name: '朗读控制', exact: true }).click();
    const panel = page.getByRole('dialog', { name: '朗读控制' });
    const controls = panel.getByRole('group', { name: '播放控制' });
    const body = panel.locator('.reader-panel-body');

    for (const viewport of [{ width: 812, height: 375 }, { width: 320, height: 640 }]) {
      await page.setViewportSize(viewport);
      const before = (await controls.boundingBox())!.y;
      await body.evaluate((element) => { element.scrollTop = element.scrollHeight; });
      await expect.poll(() => body.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
      expect((await controls.boundingBox())!.y).toBeCloseTo(before, 1);
      for (const name of ['上一句', '开始朗读', '下一句', '停止']) {
        const button = controls.getByRole('button', { name, exact: true });
        await expect(button).toBeInViewport({ ratio: 1 });
        const { width, height } = (await button.boundingBox())!;
        expect(width).toBeGreaterThanOrEqual(44);
        expect(height).toBeGreaterThanOrEqual(44);
      }
    }
  });

  test('book card opens the book', async ({ page }) => {
    await installBrowserStubs(page, { authenticated: true });
    await mockAuthVerified(page);
    await mockPopulatedShelfApis(page);
    await gotoStable(page, '/shelf');
    const heading = (await page.getByRole('heading', { name: '我的书库' }).boundingBox())!;
    const resume = (await page.getByRole('button', { name: /^继续阅读：/ }).boundingBox())!;
    const upload = (await page.getByRole('button', { name: '上传书籍', exact: true }).boundingBox())!;
    expect(heading.x + heading.width).toBeLessThan(resume.x);
    // The primary action lives in the sticky header, above the page content.
    expect(upload.y + upload.height).toBeLessThan(heading.y);
    await expect(page.getByRole('heading', { name: '红楼梦', exact: true })).toHaveCount(1);
    const read = page.getByRole('button', { name: '阅读《红楼梦》', exact: true });
    await expect(read.locator('.shelf-book-details').getByText('曹雪芹', { exact: true })).toBeVisible();
    const category = (await page.getByRole('group', { name: '书籍分类筛选' }).boundingBox())!;
    const organize = (await page.getByRole('button', { name: '更多书库操作' }).boundingBox())!;
    // Category chips sit on their own row; sort, view mode and management share the row below.
    expect(category.y + category.height).toBeLessThanOrEqual(organize.y + 1);
    expect(organize.x).toBeGreaterThan(category.x);
    await expect(read).toBeVisible();
    await mockReaderHappyPath(page);
    await read.click();
    await expect(page).toHaveURL(/\/read\/book-1/);
    await expect(page.getByRole('heading', { name: 'E2E Sample Book' })).toBeVisible();
  });

  for (const width of [320, 390, 818, 1280]) {
    test(`book cards align with mixed title lengths at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 923 });
      await installBrowserStubs(page, { authenticated: true });
      await mockAuthVerified(page);
      const shelf = await mockMutableShelfApis(page);
      shelf.books = shelf.books.slice(0, 2);
      shelf.books[0].title = 'Go 语言精进之路：从新手到高手的编程思想、方法和技巧';
      shelf.books[1].title = '中国近代史';
      await gotoStable(page, '/shelf');

      const cards = page.locator('article.shelf-book-card');
      await expect(cards).toHaveCount(2);
      const geometry = await cards.evaluateAll((elements) => elements.map((card) => {
        const bounds = card.getBoundingClientRect();
        const menu = card.querySelector('.shelf-book-menu')!.getBoundingClientRect();
        const progress = card.querySelector('[data-book-progress]')!.getBoundingClientRect();
        const title = card.querySelector('.shelf-book-details h2')!.getBoundingClientRect();
        const author = card.querySelector('.shelf-book-details p')!.getBoundingClientRect();
        const metaGroup = card
          .querySelector('[data-book-progress]')!
          .parentElement!.parentElement!.getBoundingClientRect();
        const cover = card.querySelector(':scope > button > div')!.getBoundingClientRect();
        return {
          top: bounds.top,
          height: bounds.height,
          menuTop: menu.top,
          progressTop: progress.top,
          titleHeight: title.height,
          authorTop: author.top,
          authorBottom: author.bottom,
          titleBottom: title.bottom,
          metaTop: metaGroup.top,
          coverWidth: cover.width,
          coverHeight: cover.height,
        };
      }));

      expect(geometry[0].titleHeight).toBeGreaterThan(geometry[1].titleHeight);
      expect(geometry[0].authorTop - geometry[0].titleBottom).toBeGreaterThanOrEqual(4);
      expect(geometry[0].metaTop - geometry[0].authorBottom).toBeGreaterThanOrEqual(6);
      expect(geometry[0].top).toBeCloseTo(geometry[1].top, 1);
      expect(geometry[0].height).toBeCloseTo(geometry[1].height, 1);
      expect(geometry[0].menuTop).toBeCloseTo(geometry[1].menuTop, 1);
      expect(geometry[0].progressTop).toBeCloseTo(geometry[1].progressTop, 1);
      for (const card of geometry) {
        expect(card.coverHeight).toBeCloseTo(card.coverWidth * 7 / 5, 1);
      }
    });
  }

  test('book action menus keep the same width with short and long titles', async ({ page }) => {
    await installBrowserStubs(page, { authenticated: true });
    await mockAuthVerified(page);
    const shelf = await mockMutableShelfApis(page);
    const longTitle = 'Go语言精进之路：从新手到高手的编程思想、方法和技巧'.repeat(2);
    const shortTitle = '红楼梦';
    shelf.books = shelf.books.slice(0, 2);
    shelf.books[0].title = longTitle;
    shelf.books[1].title = shortTitle;
    await gotoStable(page, '/shelf');

    for (const width of [1280, 320]) {
      await page.setViewportSize({ width, height: 844 });

      for (const title of [longTitle, shortTitle]) {
        await page.getByRole('button', { name: `更多操作：《${title}》`, exact: true }).click();
        const menu = page.getByRole('menu');
        await expect(menu).toHaveCSS('width', '256px');
        await expect(menu).toBeInViewport({ ratio: 1 });
        await expect(menu.getByText('EPUB', { exact: true })).toBeVisible();

        const titleLines = await menu.getByText(title, { exact: true }).evaluate((element) => {
          const lineHeight = parseFloat(getComputedStyle(element).lineHeight);
          return Math.round(element.getBoundingClientRect().height / lineHeight);
        });
        expect(titleLines).toBe(title === longTitle ? 2 : 1);
        await page.keyboard.press('Escape');
        await expect(menu).toBeHidden();
      }
    }
  });

  test('library actions fit in landscape and return keyboard focus on Escape', async ({ page }) => {
    await page.setViewportSize({ width: 568, height: 260 });
    await installBrowserStubs(page, { authenticated: true });
    await mockAuthVerified(page);
    await mockPopulatedShelfApis(page);
    await gotoStable(page, '/shelf');
    const trigger = page.getByRole('button', { name: '更多书库操作' });
    await trigger.press('ArrowUp');
    const menu = page.getByRole('menu', { name: '书库操作' });
    await expect(menu).toBeInViewport({ ratio: 1 });
    await expect(menu.getByRole('menuitem', { name: '批量操作' })).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(menu.getByRole('menuitem', { name: '管理分类' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(trigger).toBeFocused();
  });

  test('book actions stay reachable in a short landscape viewport', async ({ page }) => {
    await page.setViewportSize({ width: 568, height: 260 });
    await installBrowserStubs(page, { authenticated: true });
    await mockAuthVerified(page);
    await mockPopulatedShelfApis(page);
    await gotoStable(page, '/shelf');

    const trigger = page.getByRole('button', { name: '更多操作：《红楼梦》' });
    await trigger.press('ArrowDown');
    const menu = page.getByRole('menu');
    await expect(menu).toBeInViewport({ ratio: 1 });
    expect(await menu.evaluate((element) => element.scrollHeight)).toBeGreaterThan(
      (await menu.boundingBox())!.height,
    );

    const remove = menu.getByRole('menuitem', { name: '删除图书' });
    await remove.focus();
    await expect(remove).toBeInViewport({ ratio: 1 });
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(trigger).toBeFocused();
  });

  test('long fallback titles keep the format visible on narrow phones', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 844 });
    await installBrowserStubs(page, { authenticated: true });
    await mockAuthVerified(page);
    const shelf = await mockMutableShelfApis(page);
    const title = '一本关于世界历史与人类文明漫长旅途的书';
    shelf.books[0].title = title;
    await gotoStable(page, '/shelf');
    const card = page.getByRole('button', { name: `阅读《${title}》`, exact: true });
    const cover = card.locator('.book-cover-fallback');
    const coverBounds = (await cover.boundingBox())!;
    const format = (await cover.getByText('EPUB', { exact: true }).boundingBox())!;
    const coverTitle = (await cover.getByText(title, { exact: true }).boundingBox())!;
    expect(coverTitle.y).toBeGreaterThan(coverBounds.y);
    expect(coverTitle.y + coverTitle.height).toBeLessThan(format.y);
  });

  test('reader and preview load the same bundled Chinese font at the selected size', async ({
    page,
  }) => {
    await installBrowserStubs(page, { authenticated: true });
    await page.addInitScript(() => {
      localStorage.setItem('z-reader-theme', JSON.stringify({
        preset: 'light', fontFamily: 'classic', fontSize: 32,
      }));
    });
    await mockReaderHappyPath(page);
    await gotoStable(page, '/read/book-1');
    await expect(page.getByRole('heading', { name: 'E2E Sample Book' })).toBeVisible();

    await expect.poll(async () => {
      return page.evaluate(async () => {
        const host = document.querySelector('[data-zr-reader="reflow"]');
        if (!host?.shadowRoot?.querySelector('.zr-chapter-body')) return false;
        await document.fonts.ready;
        return Array.from(document.fonts).some((face) =>
          face.family.includes('LXGW WenKai TC') && face.status === 'loaded'
        );
      }).catch(() => false);
    }).toBe(true);

    const bodyFont = await page.locator('[data-zr-reader="reflow"]').evaluate((host) => {
      const body = host.shadowRoot!.querySelector('.zr-chapter-body')!;
      return getComputedStyle(body).fontFamily;
    });
    expect(bodyFont).toContain('LXGW WenKai TC');
    await page.getByRole('button', { name: '字号与排版', exact: true }).click();
    const preview = page.getByRole('region', { name: '阅读效果预览' });
    const passage = preview.getByText('文字应该安静地留在页面里。');
    await expect(passage).toBeVisible();
    await expect(passage).toHaveCSS('font-size', '32px');
    await expect(passage).toHaveCSS('font-family', bodyFont);
    await expect(page.getByRole('button', { name: '净白', exact: true })).toBeVisible();
  });

  test('reader location controls fit in compact portrait and landscape viewports', async ({ page }) => {
    await page.setViewportSize({ width: 812, height: 375 });
    await installBrowserStubs(page, { authenticated: true, preset: 'dark' });
    await mockReaderHappyPath(page);
    await gotoStable(page, '/read/book-1');

    const tocTrigger = page.getByRole('button', { name: '目录', exact: true });
    await tocTrigger.click();
    const toc = page.getByRole('dialog', { name: '目录', exact: true });
    const chapter = toc.getByRole('button', { name: /^第二章 续篇/ });
    const scrubber = toc.getByRole('slider', { name: '跳转阅读进度' });
    await expect(chapter).toBeInViewport({ ratio: 1 });
    await expect(scrubber).toBeInViewport({ ratio: 1 });
    expect((await chapter.boundingBox())!.x).toBeLessThan((await scrubber.boundingBox())!.x);

    await scrubber.fill('75');
    await scrubber.dispatchEvent('change');
    const inSheetReturn = toc.getByRole('button', { name: /^返回原位/ });
    await expect(inSheetReturn).toBeInViewport({ ratio: 1 });
    await page.keyboard.press('Escape');
    const returnGroup = page.getByRole('group', { name: '返回原位' });
    await page.setViewportSize({ width: 320, height: 640 });
    await expect(returnGroup.getByRole('button')).toHaveCount(2);
    for (const control of await returnGroup.getByRole('button').all()) {
      await expect(control).toBeInViewport({ ratio: 1 });
      const bounds = (await control.boundingBox())!;
      expect(bounds.width).toBeGreaterThanOrEqual(44);
      expect(bounds.height).toBeGreaterThanOrEqual(44);
    }
    await returnGroup.getByRole('button', { name: /^返回原位/ }).click();
    await expect(returnGroup).toBeHidden();

    await page.getByRole('button', { name: '更多阅读操作' }).click();
    await page.getByRole('dialog', { name: '阅读操作' })
      .getByRole('button', { name: '书内搜索', exact: true }).click();
    const search = page.getByRole('dialog', { name: '书内搜索' });
    const input = search.getByRole('searchbox');
    await input.fill('样例书第二章');
    await input.press('Enter');
    await expect(search.getByRole('button', { name: /跳转到.*样例书第二章/ }).first()).toBeVisible();
    const clear = search.getByRole('button', { name: '清空搜索词' });
    await expect(clear).toBeInViewport({ ratio: 1 });
    expect((await clear.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await clear.click();
    await expect(input).toBeFocused();
    await expect(input).toHaveValue('');
    await expect(search.getByRole('button', { name: /跳转到.*样例书第二章/ })).toHaveCount(0);
    await expect(search.getByText('最近搜索')).toBeVisible();
  });

  test('bookmarks keep search and note actions within reach in a short viewport', async ({ page }) => {
    await page.setViewportSize({ width: 812, height: 375 });
    await installBrowserStubs(page, { authenticated: true, preset: 'dark' });
    const mock = await mockReaderHappyPath(page);
    mock.bookmarks.push({
      id: 'target-bookmark', book_id: 'book-1', user_id: 'reader',
      cfi: 'zr:v1:sec=1', percentage: 50, chapter: '第二章 续篇',
      note: '待续读的段落', created_at: '2026-01-20T08:00:00Z',
    });
    await gotoStable(page, '/read/book-1');
    await page.getByRole('button', { name: '更多阅读操作' }).click();
    await page.getByRole('dialog', { name: '阅读操作' })
      .getByRole('button', { name: '书签', exact: true }).click();

    const sheet = page.getByRole('dialog', { name: '书签' });
    const search = sheet.getByRole('searchbox', { name: '搜索书签' });
    await search.fill('待续读');
    const exportButton = sheet.getByRole('button', { name: '书签导出' });
    await exportButton.press('Enter');
    const menu = sheet.getByRole('menu');
    await expect(menu.getByRole('menuitem', { name: '复制 Markdown' })).toBeInViewport({ ratio: 1 });
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(exportButton).toBeFocused();
    await expect(search).toHaveValue('待续读');

    const edit = sheet.getByRole('button', { name: '编辑书签备注：第二章 续篇' });
    await edit.click();
    const note = sheet.getByRole('textbox', { name: '书签备注' });
    const save = sheet.getByRole('button', { name: '保存', exact: true });
    await expect(note).toBeInViewport({ ratio: 1 });
    await expect(save).toBeInViewport({ ratio: 1 });
    expect((await save.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await expect(note).toHaveCSS('font-size', '16px');

    await note.fill('保留的草稿');
    await sheet.getByRole('button', { name: '关闭书签' }).click();
    const keep = sheet.getByRole('button', { name: '继续编辑' });
    await expect(keep).toBeFocused();
    await keep.click();
    await expect(note).toHaveValue('保留的草稿');
    await expect(note).toBeFocused();

    await note.press('Escape');
    await sheet.getByRole('button', { name: '放弃修改' }).click();
    await expect(edit).toBeFocused();
    await expect(search).toHaveValue('待续读');

    await edit.click();
    await note.fill('这条草稿不保存');
    await sheet.getByRole('button', { name: '关闭书签' }).click();
    await sheet.getByRole('button', { name: '放弃修改' }).click();
    await expect(sheet).toBeHidden();
    expect(mock.bookmarkUpdates).toEqual([]);
  });

  test('reader overflow supports keyboard focus in landscape with reduced motion', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 812, height: 375 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await installBrowserStubs(page, { authenticated: true, preset: 'dark' });
    await mockReaderHappyPath(page);
    await page.goto('/read/book-1', { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { name: 'E2E Sample Book' })).toBeVisible();
    const more = page.getByRole('button', { name: '更多阅读操作' });
    await more.focus();
    await page.keyboard.press('Enter');
    const actions = page.getByRole('dialog', { name: '阅读操作' });
    await expect(actions.getByRole('button', { name: '书签', exact: true })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(more).toBeFocused();
    await expect(actions).toBeHidden();
    await expect(page).toHaveURL(/\/read\/book-1/);

    const settings = page.locator('header.reader-chrome').getByRole('button', { name: '字号与排版', exact: true });
    await settings.focus();
    await page.keyboard.press('Enter');
    const sheet = page.getByRole('dialog').filter({
      has: page.getByRole('heading', { name: '阅读偏好' }),
    });
    await expect(sheet).toBeVisible();
    const box = await sheet.boundingBox();
    expect(box!.y).toBeGreaterThanOrEqual(0);
    expect(box!.y + box!.height).toBeLessThanOrEqual(375);
    const body = sheet.locator('.reader-panel-body');
    const preview = sheet.getByRole('region', { name: '阅读效果预览' });
    const previewInitialBox = (await preview.boundingBox())!;
    const tabsInitialBox = (await sheet.getByRole('tablist').boundingBox())!;
    await expect(preview.getByText('文字应该安静地留在页面里。')).toBeInViewport();
    const scrolled = await body.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
      return element.scrollTop;
    });
    expect(scrolled).toBeGreaterThan(0);
    await sheet.getByRole('tab', { name: '版面' }).press('Enter');
    await expect.poll(() => body.evaluate((element) => element.scrollTop)).toBe(0);
    await expect(sheet.getByRole('heading', { name: '版心宽度' })).toBeInViewport();
    await expect(preview).toBeInViewport({ ratio: 1 });
    expect((await preview.boundingBox())!.y).toBeCloseTo(previewInitialBox.y, 1);
    expect((await sheet.getByRole('tablist').boundingBox())!.y).toBeCloseTo(tabsInitialBox.y, 1);
    await expect(preview.getByText('文字应该安静地留在页面里。')).toBeInViewport();
    await expect(sheet.getByRole('heading', { name: '版心宽度' })).toBeInViewport();
    await page.keyboard.press('Escape');
    await expect(sheet).toBeHidden();
    await expect(settings).toBeFocused();
  });

  test('mobile quick bar opens sheets via real clicks and avoids occlusion across portrait and landscape', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installBrowserStubs(page, {
      authenticated: true,
      preset: 'light',
      readerChrome: 'visible',
    });
    await mockReaderHappyPath(page);
    await page.route('**/api/voices', (route) => route.fulfill({ json: [] }));
    await page.route('**/api/tts/warmup', (route) => route.fulfill({ status: 204, body: '' }));
    await gotoStable(page, '/read/book-1');
    await expect(page.locator('[data-zr-reader="reflow"] .zr-chapter-body').first()).toBeVisible();

    const header = page.locator('header.reader-chrome');
    const frame = page.locator('.reader-page-frame');
    const statusShell = page.locator('.reader-status-bar-shell');
    const quickBar = page.locator('[data-reader-mobile-quick-bar="true"]');
    await expect(quickBar).toBeVisible();

    const assertNoOcclusion = async () => {
      const headerBox = (await header.boundingBox())!;
      const frameBox = (await frame.boundingBox())!;
      const statusBox = (await statusShell.boundingBox())!;
      expect(frameBox.y).toBeGreaterThanOrEqual(headerBox.y + headerBox.height - 1);
      expect(frameBox.y + frameBox.height).toBeLessThanOrEqual(statusBox.y + 1);
      return frameBox;
    };

    const portraitFrame = await assertNoOcclusion();
    expect(portraitFrame.height).toBeGreaterThan(500);

    const actions: Array<{
      buttonName: string;
      dialogLocator: () => ReturnType<typeof page.locator>;
    }> = [
      { buttonName: '快捷目录', dialogLocator: () => page.getByRole('dialog', { name: '目录', exact: true }) },
      {
        buttonName: '快捷排版',
        dialogLocator: () => page.getByRole('dialog').filter({
          has: page.getByRole('heading', { name: '阅读偏好' }),
        }),
      },
      { buttonName: '快捷搜索', dialogLocator: () => page.getByRole('dialog', { name: '书内搜索', exact: true }) },
      { buttonName: '快捷朗读', dialogLocator: () => page.getByRole('dialog', { name: '朗读控制', exact: true }) },
    ];

    for (const { buttonName, dialogLocator } of actions) {
      const btn = quickBar.getByRole('button', { name: buttonName, exact: true });
      await expect(btn).toBeInViewport({ ratio: 1 });
      const box = (await btn.boundingBox())!;
      expect(box.width).toBeGreaterThanOrEqual(44);
      expect(box.height).toBeGreaterThanOrEqual(44);

      await btn.click();
      const dialog = dialogLocator();
      await expect(dialog).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
    }

    // Compact landscape hides the bottom quick bar to keep reading height unobstructed.
    await page.setViewportSize({ width: 667, height: 375 });
    await expect(quickBar).toBeHidden();
    const landscapeFrame = await assertNoOcclusion();
    expect(landscapeFrame.height).toBeGreaterThanOrEqual(200);

    // Returning to portrait restores the quick bar without occluding the page frame.
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(quickBar).toBeVisible();
    await assertNoOcclusion();
  });
});
