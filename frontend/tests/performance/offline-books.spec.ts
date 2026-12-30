import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Page, type Route } from '@playwright/test';
import { zipFixture } from './archive';
import { unlockLibrary, uploadBook } from './library';

// Minimal valid 1x1 PNG shared across chapters to verify offline media deduplication and SW serving.
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function buildMultiChapterEpub(
  title: string,
  chapters: ReadonlyArray<{ heading: string; body: string; withImage?: boolean }>,
  uniqueSalt: string,
): Buffer {
  const manifestItems = [
    ...chapters.map(
      (_, idx) => `<item id="ch${idx}" href="ch${idx}.xhtml" media-type="application/xhtml+xml"/>`,
    ),
    '<item id="fig" href="img/fig.png" media-type="image/png"/>',
  ].join('');
  const spineItems = chapters.map((_, idx) => `<itemref idref="ch${idx}"/>`).join('');
  const files: Array<[string, string | Buffer, boolean?]> = [
    ['mimetype', 'application/epub+zip'],
    [
      'META-INF/container.xml',
      '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
      true,
    ],
    [
      'book.opf',
      `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">${uniqueSalt}</dc:identifier><dc:title>${title}</dc:title><dc:language>zh-CN</dc:language></metadata><manifest>${manifestItems}</manifest><spine>${spineItems}</spine></package>`,
      true,
    ],
    ...chapters.map<[string, string, boolean]>((chapter, idx) => [
      `ch${idx}.xhtml`,
      `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>${chapter.heading}</title></head><body><h1>${chapter.heading}</h1><p>${chapter.body}</p>${chapter.withImage ? '<img src="img/fig.png" alt="章节插图"/>' : ''}</body></html>`,
      true,
    ]),
    ['img/fig.png', TINY_PNG],
    ['salt.txt', uniqueSalt],
  ];
  return zipFixture(files);
}

async function readOfflineStorage<T>(page: Page, baseKey: string): Promise<T | null> {
  return page.evaluate((key) => {
    const generation = localStorage.getItem('z-reader-library-access-generation');
    const storageKey = generation === null ? key : `z-reader-access:${generation}:${key}`;
    const raw = localStorage.getItem(storageKey);
    return raw ? JSON.parse(raw) as T : null;
  }, baseKey);
}

function createDisconnectRoute() {
  return (route: Route) => (
    route.request().serviceWorker()
      ? route.abort('internetdisconnected')
      : route.fallback()
  );
}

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
    const disconnect = createDisconnectRoute();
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

test('real pause, reopen and resume finishes offline publish with zero duplicate requests for cached chapters', async ({ page, context }) => {
  await unlockLibrary(context.request);
  const chapters = [
    { heading: '第一章', body: '第一章暂停续传正文内容', withImage: true },
    { heading: '第二章', body: '第二章暂停续传正文内容' },
    { heading: '第三章', body: '第三章暂停续传正文内容' },
    { heading: '第四章', body: '第四章暂停续传正文内容' },
    { heading: '第五章', body: '第五章暂停续传正文内容', withImage: true },
    { heading: '第六章', body: '第六章暂停续传正文内容' },
  ] as const;
  const salt = `offline-pause-resume-${Date.now()}`;
  const epub = buildMultiChapterEpub('暂停续传验收', chapters, salt);
  const id = await uploadBook(context.request, 'pause-resume.epub', 'application/epub+zip', epub);
  const title = `暂停续传 ${id.slice(0, 8)}`;
  const patchRes = await context.request.patch(`/api/books/${id}`, { data: { title } });
  expect(patchRes.ok()).toBe(true);

  const sectionRoutePattern = new RegExp(`/api/books/${id}/sections/(\\d+)(?:\\?|$)`);
  const resourceRoutePattern = new RegExp(`/api/books/${id}/resources/`);
  const disconnect = createDisconnectRoute();

  // Synchronize against sectionWorkers = 3: chapters 0..2 complete while chapter 3+ are held at the gate.
  let pauseGate: PromiseWithResolvers<void> | null = Promise.withResolvers<void>();
  const chapter3InFlight = Promise.withResolvers<void>();
  let phase: 'initial' | 'resume' = 'initial';
  const initialSectionCounts = new Map<number, number>();
  const resumeSectionCounts = new Map<number, number>();
  const resourceCounts = new Map<string, number>();

  try {
    await page.goto('/shelf');
    await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);

    await page.route(sectionRoutePattern, async (route) => {
      const pathname = new URL(route.request().url()).pathname;
      const match = pathname.match(/\/sections\/(\d+)$/);
      if (!match) {
        await route.continue();
        return;
      }
      const idx = Number(match[1]);
      const counts = phase === 'initial' ? initialSectionCounts : resumeSectionCounts;
      counts.set(idx, (counts.get(idx) ?? 0) + 1);

      const activeGate = pauseGate;
      if (activeGate && idx >= 3) {
        if (idx === 3) chapter3InFlight.resolve();
        await activeGate.promise;
        await route.abort('aborted').catch(() => {});
        return;
      }
      await route.continue();
    });

    await page.route(resourceRoutePattern, async (route) => {
      const pathname = new URL(route.request().url()).pathname;
      const key = pathname.split('/resources/')[1] ?? pathname;
      resourceCounts.set(key, (resourceCounts.get(key) ?? 0) + 1);
      await route.continue();
    });

    await page.getByRole('button', { name: `更多操作：《${title}》` }).click();
    await page.getByRole('menuitem', { name: '保存到本机' }).click();
    const saveDialog = page.getByRole('dialog', { name: '保存到本机' });
    await saveDialog.getByRole('button', { name: '保存整本' }).click();

    // Wait for chapters 0..2 to finish caching AND chapter 3 to be genuinely in flight before pausing.
    await expect(saveDialog).toContainText('已保存 3 / 6 章');
    await chapter3InFlight.promise;
    await saveDialog.getByRole('button', { name: '暂停' }).click();

    await expect(saveDialog).toContainText('已暂停：已保存 3 / 6 章');
    await expect(saveDialog.getByRole('button', { name: '继续下载' })).toBeVisible();
    await expect(saveDialog.getByRole('button', { name: '放弃已缓存进度' })).toBeVisible();

    // Formal copy must NOT be published while paused; paused checkpoint must record [0, 1, 2].
    expect(await readOfflineStorage(page, `z-reader-offline-book:${id}`)).toBeNull();
    const pausedCp = await readOfflineStorage<{
      token: string;
      status: string;
      completedIndexes: number[];
    }>(page, `z-reader-download-checkpoint:${id}`);
    expect(pausedCp).toMatchObject({ status: 'paused', completedIndexes: [0, 1, 2] });

    // Release parked in-flight requests cleanly before closing and reloading.
    const gateToRelease = pauseGate;
    pauseGate = null;
    gateToRelease?.resolve();

    await saveDialog.getByRole('button', { name: '取消' }).click();
    await expect(saveDialog).toBeHidden();

    // Reloading wipes api.ts in-memory recentSections so resume strictly proves CacheStorage reuse.
    await page.reload();
    await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);

    // Verify OfflineLibrary displays the persisted incomplete paused task.
    await page.getByRole('button', { name: '账户与外观' }).click();
    await page.getByRole('menuitem', { name: '离线书库' }).click();
    const libraryDialog = page.getByRole('dialog', { name: '离线书库' });
    await expect(libraryDialog).toContainText('未完成下载');
    await expect(libraryDialog).toContainText(title);
    await expect(libraryDialog).toContainText('已暂停 · 已保存 3 / 6 章');
    await libraryDialog.getByRole('button', { name: '关闭' }).click();
    await expect(libraryDialog).toBeHidden();

    // Reopen "保存到本机" and click "继续下载" to complete chapters 3..5.
    phase = 'resume';
    await page.getByRole('button', { name: `更多操作：《${title}》` }).click();
    await page.getByRole('menuitem', { name: '保存到本机' }).click();
    await expect(saveDialog).toContainText('已暂停：已保存 3 / 6 章');
    await saveDialog.getByRole('button', { name: '继续下载' }).click();
    await expect(saveDialog).toBeHidden({ timeout: 30_000 });

    // Quantified zero-duplicate assertions:
    // Chapters 0..2 were fetched once initially and 0 times on resume; chapters 3..5 fetched once on resume.
    expect(initialSectionCounts.get(0)).toBe(1);
    expect(initialSectionCounts.get(1)).toBe(1);
    expect(initialSectionCounts.get(2)).toBe(1);
    expect([...resumeSectionCounts.keys()].sort((a, b) => a - b)).toEqual([3, 4, 5]);
    expect(resumeSectionCounts.get(3)).toBe(1);
    expect(resumeSectionCounts.get(4)).toBe(1);
    expect(resumeSectionCounts.get(5)).toBe(1);
    // Shared image referenced by chapters 0 and 4 was downloaded only once across both attempts.
    expect(resourceCounts.get('img/fig.png')).toBe(1);

    const published = await readOfflineStorage<{ token: string; first: number; last: number }>(
      page,
      `z-reader-offline-book:${id}`,
    );
    expect(published).toMatchObject({ token: pausedCp!.token, first: 0, last: 5 });
    expect(await readOfflineStorage(page, `z-reader-download-checkpoint:${id}`)).toBeNull();

    // Go genuinely offline and verify all 6 chapters + cached image render cleanly.
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await context.route('**/*', disconnect);
    await context.setOffline(true);
    await page.goto('/shelf');
    await page.getByRole('button', { name: new RegExp(title) }).first().click();

    const body = page.locator('[data-zr-reader="reflow"] .zr-chapter-body');
    await expect(body).toContainText(chapters[0].body);
    await expect.poll(() => body.locator('img').first().evaluate(img => (
      (img as HTMLImageElement).complete && (img as HTMLImageElement).naturalWidth > 0
    ))).toBe(true);

    await page.locator('#main-content').focus();
    for (let idx = 1; idx < chapters.length; idx++) {
      await page.keyboard.press('ArrowRight');
      await expect(body).toContainText(chapters[idx].body);
    }
  } finally {
    if (pauseGate) {
      const gateToRelease = pauseGate;
      pauseGate = null;
      gateToRelease.resolve();
    }
    await page.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {});
    await context.unroute('**/*', disconnect).catch(() => {});
    await context.setOffline(false).catch(() => {});
    await page.goto('about:blank').catch(() => {});
    await context.request.delete(`/api/books/${id}`).catch(() => {});
  }
});

test('real network abort preserves existing offline copy and checkpoint, then resumes to full atomic publish with zero duplicate requests', async ({ page, context }) => {
  await unlockLibrary(context.request);
  const chapters = [
    { heading: '第一章', body: '第一章断网重试正文内容', withImage: true },
    { heading: '第二章', body: '第二章断网重试正文内容' },
    { heading: '第三章', body: '第三章断网重试正文内容' },
    { heading: '第四章', body: '第四章断网重试正文内容' },
    { heading: '第五章', body: '第五章断网重试正文内容', withImage: true },
    { heading: '第六章', body: '第六章断网重试正文内容' },
  ] as const;
  const salt = `offline-abort-resume-${Date.now()}`;
  const epub = buildMultiChapterEpub('断网重试验收', chapters, salt);
  const id = await uploadBook(context.request, 'abort-resume.epub', 'application/epub+zip', epub);
  const title = `断网重试 ${id.slice(0, 8)}`;
  const patchRes = await context.request.patch(`/api/books/${id}`, { data: { title } });
  expect(patchRes.ok()).toBe(true);

  const sectionRoutePattern = new RegExp(`/api/books/${id}/sections/(\\d+)(?:\\?|$)`);
  const resourceRoutePattern = new RegExp(`/api/books/${id}/resources/`);
  const disconnect = createDisconnectRoute();

  try {
    await page.goto('/shelf');
    await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);

    // Phase 1: Save chapters 1–2 as an intact formal offline copy.
    await page.getByRole('button', { name: `更多操作：《${title}》` }).click();
    await page.getByRole('menuitem', { name: '保存到本机' }).click();
    const saveDialog = page.getByRole('dialog', { name: '保存到本机' });
    await saveDialog.getByLabel('指定章节').check();
    await saveDialog.getByLabel('结束章').fill('2');
    await saveDialog.getByLabel('起始章').fill('1');
    await saveDialog.getByLabel('同时缓存后 2 章').uncheck();
    await saveDialog.getByRole('button', { name: '保存 2 章' }).click();
    await expect(saveDialog).toBeHidden({ timeout: 30_000 });

    const oldCopy = await readOfflineStorage<{ token: string; first: number; last: number }>(
      page,
      `z-reader-offline-book:${id}`,
    );
    expect(oldCopy).toMatchObject({ first: 0, last: 1 });

    // Reload to clear in-memory recentSections before full-book update attempt.
    await page.reload();
    await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);

    // Phase 2: Upgrade to full book while injecting deterministic network aborts on chapters >= 3.
    // Because saveSections lets in-flight chapters 0..2 settle while aborting >= 3, checkpoint is
    // deterministically [0, 1, 2] across all 3 parallel workers.
    const attempt1Counts = new Map<number, number>();
    let injectAbort = true;
    await page.route(sectionRoutePattern, async (route) => {
      const pathname = new URL(route.request().url()).pathname;
      const match = pathname.match(/\/sections\/(\d+)$/);
      if (!match) {
        await route.continue();
        return;
      }
      const idx = Number(match[1]);
      attempt1Counts.set(idx, (attempt1Counts.get(idx) ?? 0) + 1);
      if (injectAbort && idx >= 3) {
        await route.abort('failed');
        return;
      }
      await route.continue();
    });

    await page.getByRole('button', { name: `更多操作：《${title}》` }).click();
    await page.getByRole('menuitem', { name: '保存到本机' }).click();
    await saveDialog.getByLabel('整本 · 共 6 章').check();
    await saveDialog.getByRole('button', { name: '保存整本' }).click();

    await expect(saveDialog.getByRole('alert')).toContainText('下载中断');
    await expect(saveDialog).toContainText('上次下载中断：已保存 3 / 6 章');
    await expect(saveDialog.getByRole('button', { name: '继续下载' })).toBeVisible();

    // Verify intact old copy AND preserved failed checkpoint coexist cleanly.
    const stillOldCopy = await readOfflineStorage<{ token: string; first: number; last: number }>(
      page,
      `z-reader-offline-book:${id}`,
    );
    expect(stillOldCopy?.token).toBe(oldCopy!.token);
    expect(await page.evaluate(
      token => caches.has(`z-reader-copy-v1-${token}`),
      oldCopy!.token,
    )).toBe(true);
    const failedCp = await readOfflineStorage<{
      token: string;
      status: string;
      completedIndexes: number[];
    }>(page, `z-reader-download-checkpoint:${id}`);
    expect(failedCp).toMatchObject({ status: 'failed', completedIndexes: [0, 1, 2] });
    expect(failedCp!.token).not.toBe(oldCopy!.token);

    // Confirm old copy chapters 1–2 remain genuinely readable while offline.
    await saveDialog.getByRole('button', { name: '取消' }).click();
    await expect(saveDialog).toBeHidden();
    injectAbort = false;
    await page.unrouteAll({ behavior: 'ignoreErrors' });

    await context.route('**/*', disconnect);
    await context.setOffline(true);
    await page.goto('/shelf');
    await page.getByRole('button', { name: new RegExp(title) }).first().click();
    const body = page.locator('[data-zr-reader="reflow"] .zr-chapter-body');
    await expect(body).toContainText(chapters[0].body);
    await page.locator('#main-content').focus();
    await page.keyboard.press('ArrowRight');
    await expect(body).toContainText(chapters[1].body);
    await page.keyboard.press('ArrowLeft');
    await expect(body).toContainText(chapters[0].body);

    // Phase 3: Restore network, reload shelf, and resume -> only chapters [3, 4, 5] fetched, 0 duplicates.
    await context.unroute('**/*', disconnect);
    await context.setOffline(false);
    await page.goto('/shelf');
    await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);

    const resumeSectionCounts = new Map<number, number>();
    const resumeResourceCounts = new Map<string, number>();
    await page.route(sectionRoutePattern, async (route) => {
      const pathname = new URL(route.request().url()).pathname;
      const match = pathname.match(/\/sections\/(\d+)$/);
      if (match) {
        const idx = Number(match[1]);
        resumeSectionCounts.set(idx, (resumeSectionCounts.get(idx) ?? 0) + 1);
      }
      await route.continue();
    });
    await page.route(resourceRoutePattern, async (route) => {
      const pathname = new URL(route.request().url()).pathname;
      const key = pathname.split('/resources/')[1] ?? pathname;
      resumeResourceCounts.set(key, (resumeResourceCounts.get(key) ?? 0) + 1);
      await route.continue();
    });

    await page.getByRole('button', { name: `更多操作：《${title}》` }).click();
    await page.getByRole('menuitem', { name: '保存到本机' }).click();
    await expect(saveDialog).toContainText('上次下载中断：已保存 3 / 6 章');
    await saveDialog.getByRole('button', { name: '继续下载' }).click();
    await expect(saveDialog).toBeHidden({ timeout: 30_000 });

    expect(attempt1Counts.get(0)).toBe(1);
    expect(attempt1Counts.get(1)).toBe(1);
    expect(attempt1Counts.get(2)).toBe(1);
    expect([...resumeSectionCounts.keys()].sort((a, b) => a - b)).toEqual([3, 4, 5]);
    expect(resumeSectionCounts.get(3)).toBe(1);
    expect(resumeSectionCounts.get(4)).toBe(1);
    expect(resumeSectionCounts.get(5)).toBe(1);
    // Shared image was already cached in staging during attempt 1 -> 0 resource requests on resume!
    expect(resumeResourceCounts.size).toBe(0);

    // Atomic publish replaced old copy, reused checkpoint token, cleared checkpoint, evicted old cache.
    const updatedCopy = await readOfflineStorage<{ token: string; first: number; last: number }>(
      page,
      `z-reader-offline-book:${id}`,
    );
    expect(updatedCopy).toMatchObject({ token: failedCp!.token, first: 0, last: 5 });
    expect(await readOfflineStorage(page, `z-reader-download-checkpoint:${id}`)).toBeNull();
    await expect.poll(() => page.evaluate(
      token => caches.has(`z-reader-copy-v1-${token}`),
      oldCopy!.token,
    )).toBe(false);

    // Go offline and verify all 6 chapters (including newly downloaded chapters 4–6) are readable.
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await context.route('**/*', disconnect);
    await context.setOffline(true);
    await page.goto('/shelf');
    await page.getByRole('button', { name: new RegExp(title) }).first().click();

    await expect(body).toContainText('断网重试正文内容');
    await page.locator('#main-content').focus();
    if (!(await body.textContent())?.includes(chapters[0].body)) {
      await page.keyboard.press('ArrowLeft');
    }
    await expect(body).toContainText(chapters[0].body);
    for (let idx = 1; idx < chapters.length; idx++) {
      await page.keyboard.press('ArrowRight');
      await expect(body).toContainText(chapters[idx].body);
    }
  } finally {
    await page.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {});
    await context.unroute('**/*', disconnect).catch(() => {});
    await context.setOffline(false).catch(() => {});
    await page.goto('about:blank').catch(() => {});
    await context.request.delete(`/api/books/${id}`).catch(() => {});
  }
});
