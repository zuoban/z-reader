import { expect, test, type Page } from '@playwright/test';
import {
  gotoStable,
  installBrowserStubs,
  mockReaderHappyPath,
  type ReaderFixtureFormat,
} from './helpers/fixtures';

const MAX_TALL_PDF_PAGE_TURNS = 8;

type PagedViewportState = {
  pages: number[];
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
};

async function readPagedViewport(page: Page): Promise<PagedViewportState> {
  return page.locator('[data-zr-reader="paged"] .zr-pdf-scroll').evaluate((el) => ({
    pages: Array.from(el.querySelectorAll<HTMLElement>('[data-page-index]')).map((slot) =>
      Number(slot.dataset.pageIndex)
    ),
    scrollTop: el.scrollTop,
    clientHeight: el.clientHeight,
    scrollHeight: el.scrollHeight,
  }));
}

async function advancePagedReaderToNextPage(
  page: Page,
  fromPage: number,
  toPage: number,
  options: { expectOverflow?: boolean } = {}
): Promise<void> {
  const initial = await readPagedViewport(page);
  expect(initial.pages).toEqual([fromPage]);
  expect(initial.scrollTop).toBe(0);

  const isTallPage = initial.scrollHeight > initial.clientHeight + 1;
  if (options.expectOverflow === true) {
    expect(initial.scrollHeight).toBeGreaterThan(initial.clientHeight + 1);
  } else if (options.expectOverflow === false) {
    expect(initial.scrollHeight).toBeLessThanOrEqual(initial.clientHeight);
  }

  if (!isTallPage && initial.scrollHeight <= initial.clientHeight) {
    await page.keyboard.press('ArrowRight');
    const afterPress = await readPagedViewport(page);
    expect(afterPress.pages).toEqual([toPage]);
    await expect(
      page.locator(`[data-page-index="${toPage}"] img[data-loaded="true"]`)
    ).toBeVisible();
    const landed = await readPagedViewport(page);
    expect(landed.pages).toEqual([toPage]);
    expect(landed.scrollTop).toBe(0);
    return;
  }

  let state = initial;
  if (isTallPage) {
    // Tall overflowing pages scroll vertically within the current page before turning.
    await page.keyboard.press('ArrowRight');
    state = await readPagedViewport(page);
    expect(state.pages).toEqual([fromPage]);
    expect(state.scrollTop).toBeGreaterThan(initial.scrollTop);
    await expect(page.locator(`[data-page-index="${toPage}"]`)).toHaveCount(0);
    await expect(
      page.locator(`[data-page-index="${fromPage}"] img[data-loaded="true"]`)
    ).toBeVisible();
  }

  for (let turn = 0; turn < MAX_TALL_PDF_PAGE_TURNS && !state.pages.includes(toPage); turn += 1) {
    const previousScrollTop = state.scrollTop;
    await page.keyboard.press('ArrowRight');
    state = await readPagedViewport(page);
    if (!state.pages.includes(toPage)) {
      expect(state.pages).toEqual([fromPage]);
      expect(state.scrollTop).toBeGreaterThan(previousScrollTop);
    }
  }

  expect(state.pages).toEqual([toPage]);
  await expect(
    page.locator(`[data-page-index="${toPage}"] img[data-loaded="true"]`)
  ).toBeVisible();
  const landed = await readPagedViewport(page);
  expect(landed.pages).toEqual([toPage]);
  expect(landed.scrollTop).toBe(0);
}

type ServerReaderInspectResult = {
  mode: string | null;
  hasRenderedImage: boolean;
  textContent: string;
};

async function inspectServerReader(page: Page): Promise<ServerReaderInspectResult> {
  return page.locator('[data-zr-reader]').evaluate((element) => {
    const mode = element.getAttribute('data-zr-reader');
    if (mode === 'paged') {
      const img = element.querySelector('img');
      const hasRenderedImage = Boolean(img && img.getAttribute('src')?.includes('/pages/'));
      const text = element.querySelector('.zr-pdf-text-layer')?.textContent?.trim() ?? '';
      return { mode, hasRenderedImage, textContent: text };
    }
    const text = element.shadowRoot?.querySelector('.zr-chapter-body')?.textContent?.trim() ?? '';
    return { mode, hasRenderedImage: false, textContent: text };
  });
}

async function readStatusBarPercentage(page: Page): Promise<number> {
  const statusTrigger = page
    .getByRole('button', { name: '展开操作栏' })
    .or(page.getByRole('button', { name: '收起顶部操作栏' }));
  await expect(statusTrigger).toBeVisible({ timeout: 15_000 });
  const text = (await statusTrigger.textContent()) ?? '';
  const match = text.match(/(\d+(?:\.\d+)?)%/);
  return match ? Number(match[1]) : Number.NaN;
}

async function waitForFormatReaderReady(page: Page, title: string) {
  await expect(page.getByText('无法打开本书', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: title })).toBeVisible({
    timeout: 45_000,
  });
  await expect(
    page
      .getByRole('button', { name: '展开操作栏' })
      .or(page.getByRole('button', { name: '收起顶部操作栏' }))
  ).toBeVisible({ timeout: 15_000 });
}

test.describe('multi-format reader E2E', () => {
  test.describe.configure({ timeout: 90_000 });

  test.use({
    viewport: { width: 1280, height: 800 },
    colorScheme: 'light',
  });

  const formatCases: Array<{
    bookId: string;
    format: ReaderFixtureFormat;
    filename: string;
    title: string;
    author: string;
    expectMode: 'paged' | 'reflow';
    expectRenderedImage: boolean;
    firstPageText: string;
    secondPageText: string;
  }> = [
    {
      bookId: 'book-pdf-1',
      format: 'pdf',
      filename: 'sample.pdf',
      title: 'E2E Sample PDF',
      author: 'PDF Author',
      expectMode: 'paged',
      expectRenderedImage: true,
      firstPageText: 'Hello PDF Page 1',
      secondPageText: 'Hello PDF Page 2',
    },
    {
      bookId: 'book-mobi-1',
      format: 'mobi',
      filename: 'sample.mobi',
      title: 'E2E Sample MOBI',
      author: 'MOBI Author',
      expectMode: 'reflow',
      expectRenderedImage: false,
      firstPageText: 'Hello MOBI Reader',
      secondPageText: 'Second MOBI Section',
    },
    {
      bookId: 'book-azw3-1',
      format: 'azw3',
      filename: 'sample.azw3',
      title: 'E2E Sample AZW3',
      author: 'AZW3 Author',
      expectMode: 'reflow',
      expectRenderedImage: false,
      firstPageText: 'Hello AZW3 Reader',
      secondPageText: 'Second AZW3 Section',
    },
  ];

  test('keeps a PDF highlight on mobile through text reflow and a reload', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installBrowserStubs(page, { preset: 'light', authenticated: true });
    const { bookId, filename, title } = formatCases[0];
    await mockReaderHappyPath(page, bookId, { filename, title, format: 'pdf' });
    await gotoStable(page, `/read/${bookId}`);
    const host = page.locator('[data-zr-reader="paged"]');
    const span = host.locator('.zr-pdf-text-layer span[data-zr-block]').first();
    const waitForPage = async () => {
      await waitForFormatReaderReady(page, title);
      await expect(span).toHaveText(formatCases[0].firstPageText, { timeout: 20_000 });
    };
    await waitForPage();
    await span.selectText();
    const tools = page.getByRole('region', { name: '标注选中文字' });
    await tools.getByRole('button', { name: '蓝色高亮' }).click();
    await tools.getByRole('button', { name: '保存标注' }).click();
    const mark = host.locator('[data-zr-mark="blue"]').first();
    await expect(mark).toBeVisible();
    const printed = (await span.boundingBox())!;
    const highlight = (await mark.boundingBox())!;
    expect(highlight.x).toBeCloseTo(printed.x, 0);
    expect(highlight.width).toBeCloseTo(printed.width, 0);
    await host.getByRole('button', { name: /文本重排/ }).click();
    await expect(host.locator('.zr-pdf-reflow-text').first()).toContainText('Hello PDF');
    await expect(mark).toBeVisible();
    await page.reload();
    await waitForPage();
    await expect(mark).toBeVisible();
  });

  test('applies common preferences to PDF scrolling and text reflow', async ({ page }) => {
    await installBrowserStubs(page, { preset: 'light', authenticated: true });
    const { bookId, filename, title } = formatCases[0];
    await mockReaderHappyPath(page, bookId, { filename, title, format: 'pdf' });
    await gotoStable(page, `/read/${bookId}`);
    await waitForFormatReaderReady(page, title);

    const pdf = page.locator('[data-zr-reader="paged"]');
    const firstPage = pdf.locator('[data-page-index="0"]');
    await expect(firstPage.locator('img')).toBeVisible();
    const textMode = pdf.getByRole('button', { name: '文本重排' });
    await expect(textMode).toHaveAttribute('aria-pressed', 'false');
    const toggleToolbar = page.getByRole('button', { name: '展开操作栏' });
    if (await toggleToolbar.isVisible()) await toggleToolbar.click();
    await page.getByTitle('字号与排版').press('Enter');
    const basic = page.getByRole('tabpanel', { name: '基础设置' });
    await basic.getByRole('slider', { name: '字号大小' }).press('ArrowRight');
    await basic.getByRole('button', { name: '滚动模式' }).click();
    await page.keyboard.press('Escape');

    await expect(pdf.locator('.zr-pdf-page')).toHaveCount(2);
    await expect(firstPage.locator('img')).toBeVisible();
    await textMode.click();
    await expect(textMode).toHaveAttribute('aria-pressed', 'true');
    await expect(firstPage.locator('.zr-pdf-reflow-text')).toHaveCSS('font-size', '18px');
    await expect(firstPage.locator('img')).toHaveCount(0);
  });

  for (const tc of formatCases) {
    test(`opens, renders, navigates, and persists progress for ${tc.format.toUpperCase()}`, async ({
      page,
    }) => {
      const pageErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));

      await installBrowserStubs(page, { preset: 'light', authenticated: true });
      const mock = await mockReaderHappyPath(page, tc.bookId, {
        filename: tc.filename,
        title: tc.title,
        author: tc.author,
        format: tc.format,
      });

      await gotoStable(page, `/read/${tc.bookId}`);
      await expect(page).toHaveURL(new RegExp(`/read/${tc.bookId}$`));
      await waitForFormatReaderReady(page, tc.title);

      expect(mock.fileHits).toBe(0);
      expect(mock.manifestHits).toBeGreaterThan(0);

      await expect
        .poll(() => inspectServerReader(page), { timeout: 20_000 })
        .toEqual({
          mode: tc.expectMode,
          hasRenderedImage: tc.expectRenderedImage,
          textContent: expect.stringContaining(tc.firstPageText),
        });

      const initialPct = await readStatusBarPercentage(page);
      expect(Number.isFinite(initialPct)).toBe(true);

      // Focus main reader area and navigate to the next page/section with ArrowRight.
      await page.locator('#main-content').focus();
      if (tc.format === 'pdf') {
        await expect(page.locator('[data-page-index="0"] img[data-loaded="true"]')).toBeVisible();
        await advancePagedReaderToNextPage(page, 0, 1, { expectOverflow: true });
      } else {
        await page.keyboard.press('ArrowRight');
      }

      await expect
        .poll(() => inspectServerReader(page), { timeout: 15_000 })
        .toEqual({
          mode: tc.expectMode,
          hasRenderedImage: tc.expectRenderedImage,
          textContent: expect.stringContaining(tc.secondPageText),
        });

      // Status bar progress should advance after turning to page 2.
      await expect
        .poll(() => readStatusBarPercentage(page), { timeout: 10_000 })
        .toBeGreaterThan(initialPct);

      // Progress persistence request should succeed without errors.
      await expect
        .poll(
          () =>
            mock.progressSaves.some(
              (save) => save.cfi.length > 0 && save.percentage > initialPct
            ),
          { timeout: 15_000 }
        )
        .toBe(true);

      await expect(page.getByText('无法打开本书', { exact: true })).toHaveCount(0);
      expect(pageErrors).toEqual([]);
    });
  }

  test('turns directly to the next physical PDF page when the page fits the viewport', async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.setViewportSize({ width: 480, height: 800 });
    await installBrowserStubs(page, { preset: 'light', authenticated: true });
    const tc = formatCases[0];
    const bookId = `${tc.bookId}-fit`;
    await mockReaderHappyPath(page, bookId, {
      filename: tc.filename,
      title: tc.title,
      author: tc.author,
      format: tc.format,
    });

    await gotoStable(page, `/read/${bookId}`);
    await waitForFormatReaderReady(page, tc.title);
    await expect(page.locator('[data-page-index="0"] img[data-loaded="true"]')).toBeVisible();
    await expect
      .poll(() => inspectServerReader(page), { timeout: 20_000 })
      .toEqual({
        mode: 'paged',
        hasRenderedImage: true,
        textContent: expect.stringContaining(tc.firstPageText),
      });

    await page.locator('#main-content').focus();
    await advancePagedReaderToNextPage(page, 0, 1, { expectOverflow: false });

    await expect
      .poll(() => inspectServerReader(page), { timeout: 15_000 })
      .toEqual({
        mode: 'paged',
        hasRenderedImage: true,
        textContent: expect.stringContaining(tc.secondPageText),
      });
    expect(pageErrors).toEqual([]);
  });
});
