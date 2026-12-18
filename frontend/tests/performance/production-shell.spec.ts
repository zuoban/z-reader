import { readFile } from 'node:fs/promises';
import { expect, test, type Page, type Route } from '@playwright/test';
import { unlockLibrary } from './library';

const smoke = { tag: '@reader-smoke' };

async function openControlledHome(page: Page) {
  await page.goto('/');
  await expect(page.getByRole('main')).toBeVisible();
  await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
}

test('Go serves the SPA and the PWA provides useful public screens offline', smoke, async ({
  page, context, request,
}) => {
  const shell = await request.get('/');
  expect(shell.ok()).toBeTruthy();
  expect(shell.headers()['cache-control']).toBe('no-cache');
  const html = await shell.text();

  const readerPath = '/read/production-smoke?layout=native';
  for (const route of ['/login', '/shelf', readerPath]) {
    const response = await request.get(route);
    expect(response.ok(), route).toBeTruthy();
    expect(await response.text()).toBe(html);
  }
  for (const route of ['/api/unknown', '/assets/missing.js', '/.vite/manifest.json']) {
    const response = await request.get(route, { headers: { Accept: 'text/html' } });
    expect(response.status(), route).toBe(404);
    expect(response.headers()['content-type']).not.toContain('text/html');
  }
  expect((await request.get('/api/auth/verify')).status()).toBe(401);

  await openControlledHome(page);
  const origin = new URL(page.url()).origin;
  const sameOrigin = (url: URL) => url.origin === origin;
  // Chromium can still perform network requests from the worker while the page is offline.
  const disconnectWorker = async (route: Route) => {
    if (route.request().serviceWorker()) {
      await route.abort('internetdisconnected');
    } else {
      await route.fallback();
    }
  };
  await context.route(sameOrigin, disconnectWorker);
  await context.setOffline(true);
  const login = await page.goto('/login');
  expect(login?.fromServiceWorker()).toBe(true);
  await expect(page.getByRole('heading', { name: '解锁书库' })).toBeVisible();

  const shelf = await page.goto('/shelf');
  expect(shelf?.fromServiceWorker()).toBe(true);
  await expect(page.getByRole('heading', { name: '此页面暂无法离线打开' })).toBeVisible();
  await expect(page.getByRole('button', { name: '刷新页面' })).toBeDisabled();

  await page.addInitScript(() => {
    if (location.pathname === '/read/production-smoke') {
      const count = Number(sessionStorage.getItem('test:reader-documents'));
      sessionStorage.setItem('test:reader-documents', String(count + 1));
    }
  });
  const readerDocumentCount = () => page.evaluate(() => sessionStorage.getItem('test:reader-documents'));
  const reader = await page.goto(readerPath);
  expect(reader?.fromServiceWorker()).toBe(true);
  await expect(page.getByRole('heading', { name: '此页面暂无法离线打开' })).toBeVisible();
  await expect(page.getByRole('button', { name: '刷新页面' })).toBeDisabled();
  await expect(page.getByRole('link', { name: '返回首页' })).toHaveAttribute('href', '/');
  expect(await readerDocumentCount()).toBe('1');

  await context.unroute(sameOrigin, disconnectWorker);
  await context.setOffline(false);
  await expect(page.getByRole('button', { name: '刷新页面' })).toBeEnabled();
  expect(await readerDocumentCount()).toBe('1');
});

test('a controlled page gets authenticated API responses without caching them', smoke, async ({
  page, context,
}) => {
  await unlockLibrary(context.request);
  await openControlledHome(page);
  const endpoint = '/api/auth/verify';
  const [networkResponse, online] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === endpoint),
    page.evaluate(async (url) => {
      const response = await fetch(url);
      return { status: response.status, body: await response.json() };
    }, endpoint),
  ]);
  expect(online).toMatchObject({ status: 200, body: { valid: true } });
  expect(networkResponse.fromServiceWorker()).toBe(false);
  expect(await page.evaluate(async url => Boolean(await caches.match(url)), endpoint)).toBe(false);

  await context.setOffline(true);
  const offlineStatus = await page.evaluate(async (url) => {
    try {
      return (await fetch(url)).status;
    } catch {
      return null;
    }
  }, endpoint);
  expect(offlineStatus).toBeNull();
});

for (const replacementWorks of [true, false]) {
  test(`open tab recovers from a removed lazy chunk ${replacementWorks ? 'after reload' : 'without a reload loop'}`, smoke, async ({
    page, context,
  }) => {
    const manifest = JSON.parse(await readFile('dist/.vite/manifest.json', 'utf8'));
    const shelfChunk = `/${manifest['src/app/shelf/route.tsx'].file}`;
    const destination = '/shelf?layout=native#library';
    let deployed = false;
    const missingChunkPhases = new Set<string>();
    const documentRequests: string[] = [];
    page.on('request', request => {
      const url = new URL(request.url());
      if (request.isNavigationRequest() && url.pathname === '/shelf') {
        documentRequests.push(url.pathname + url.search);
      }
    });
    await context.route(`**${shelfChunk}`, async route => {
      const reloaded = documentRequests.length > 0;
      if (deployed && (!replacementWorks || !reloaded)) {
        missingChunkPhases.add(reloaded ? 'after reload' : 'before reload');
        await route.fulfill({ status: 404, contentType: 'text/plain', body: 'Removed by deployment' });
      } else {
        await route.continue();
      }
    });

    await unlockLibrary(context.request);
    await openControlledHome(page);
    // Change the server's asset availability while the original document stays open.
    deployed = true;
    await page.evaluate(path => {
      history.pushState(null, '', path);
      window.dispatchEvent(new PopStateEvent('popstate'));
    }, destination);

    if (replacementWorks) {
      await expect(page.getByRole('heading', { name: '我的书库' })).toBeVisible();
    } else {
      await expect(page.getByRole('heading', { name: '页面文件加载失败' })).toBeVisible();
      await expect(page.getByRole('button', { name: '重试', exact: true })).toHaveCount(0);
      await expect(page.getByRole('button', { name: '刷新页面' })).toBeEnabled();
    }
    await expect(page).toHaveURL(destination);
    expect([...missingChunkPhases]).toEqual(replacementWorks ? ['before reload'] : ['before reload', 'after reload']);
    expect(documentRequests).toEqual(['/shelf?layout=native']);
  });
}
