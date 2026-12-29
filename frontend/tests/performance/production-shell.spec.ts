import { readFile } from 'node:fs/promises';
import { expect, test, type Page, type Route } from '@playwright/test';
import { test as libraryTest } from './library';

const smoke = { tag: '@reader-smoke' };

async function openControlledHome(page: Page) {
  await page.goto('/');
  await expect(page.getByRole('main')).toBeVisible();
  await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
}

async function cachedPathnames(page: Page) {
  return page.evaluate(async () => {
    const paths: string[] = [];
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      for (const req of await cache.keys()) paths.push(new URL(req.url).pathname);
    }
    return paths;
  });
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
  await expect(page.getByRole('heading', { name: '我的书库' })).toBeVisible();
  await expect(page.getByRole('heading', { name: '当前处于离线状态' })).toBeVisible();
  await expect(page.getByRole('heading', { name: '此页面暂无法离线打开' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '重试连接' })).toBeEnabled();
  const cached = await cachedPathnames(page);
  expect(cached).not.toContain('/shelf');
  expect(cached.some(pathname => pathname.startsWith('/api'))).toBe(false);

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

test('PWA cold-start launch to start_url (/shelf) works offline without caching private routes', smoke, async ({
  page, context, request,
}) => {
  const webManifest = await (await request.get('/manifest.json')).json();
  expect(webManifest.start_url).toBe('/shelf');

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

  // Simulate launching the installed PWA cold directly to start_url with no existing app tab.
  const coldPage = await context.newPage();
  await page.close();

  const launch = await coldPage.goto(webManifest.start_url);
  expect(launch?.fromServiceWorker()).toBe(true);
  await expect(coldPage.getByRole('heading', { name: '我的书库' })).toBeVisible();
  await expect(coldPage.getByRole('heading', { name: '当前处于离线状态' })).toBeVisible();
  await expect(coldPage.getByRole('heading', { name: '此页面暂无法离线打开' })).toHaveCount(0);

  // Clicking retry while offline reports the failure cleanly without crashing on lazy toast assets.
  await coldPage.getByRole('button', { name: '重试连接' }).click();
  await expect(coldPage.getByText('仍无法连接服务器，请检查网络后再试')).toBeVisible();
  await expect(coldPage.getByRole('heading', { name: '当前处于离线状态' })).toBeVisible();
  await expect(coldPage.getByRole('heading', { name: '此页面暂无法离线打开' })).toHaveCount(0);

  const cached = await cachedPathnames(coldPage);
  expect(cached).toContain('/');
  expect(cached).not.toContain('/shelf');
  expect(cached.some(pathname => pathname.startsWith('/api'))).toBe(false);

  await context.unroute(sameOrigin, disconnectWorker);
  await context.setOffline(false);
  await expect(coldPage.getByRole('heading', { name: '解锁书库' })).toBeVisible();
  await expect(coldPage).toHaveURL(/\/login$/);
});

libraryTest('a controlled page gets authenticated API responses without caching them', smoke, async ({
  page, context,
}) => {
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
  libraryTest(`open tab recovers from a removed lazy chunk ${replacementWorks ? 'after reload' : 'without a reload loop'}`, smoke, async ({
    page, context,
  }) => {
    const manifest = JSON.parse(await readFile('dist/.vite/manifest.json', 'utf8'));
    const readerChunk = `/${manifest['src/app/read/[id]/route.tsx'].file}`;
    const destination = '/read/production-smoke?layout=native#chapter';
    let deployed = false;
    const missingChunkPhases = new Set<string>();
    const documentRequests: string[] = [];
    page.on('request', request => {
      const url = new URL(request.url());
      if (request.isNavigationRequest() && url.pathname === '/read/production-smoke') {
        documentRequests.push(url.pathname + url.search);
      }
    });
    await context.route(`**${readerChunk}`, async route => {
      const reloaded = documentRequests.length > 0;
      if (deployed && (!replacementWorks || !reloaded)) {
        missingChunkPhases.add(reloaded ? 'after reload' : 'before reload');
        await route.fulfill({ status: 404, contentType: 'text/plain', body: 'Removed by deployment' });
      } else {
        await route.continue();
      }
    });

    await openControlledHome(page);
    // Change the server's asset availability while the original document stays open.
    deployed = true;
    await page.evaluate(path => {
      history.pushState(null, '', path);
      window.dispatchEvent(new PopStateEvent('popstate'));
    }, destination);

    if (replacementWorks) {
      await expect(page.getByRole('alert')).toContainText('无法打开本书');
      await expect(page.getByRole('button', { name: '返回书库' })).toBeVisible();
      await expect(page.getByRole('heading', { name: '页面文件加载失败' })).toHaveCount(0);
    } else {
      await expect(page.getByRole('heading', { name: '页面文件加载失败' })).toBeVisible();
      await expect(page.getByRole('button', { name: '重试', exact: true })).toHaveCount(0);
      await expect(page.getByRole('button', { name: '刷新页面' })).toBeEnabled();
    }
    await expect(page).toHaveURL(destination);
    expect([...missingChunkPhases]).toEqual(replacementWorks ? ['before reload'] : ['before reload', 'after reload']);
    expect(documentRequests).toEqual(['/read/production-smoke?layout=native']);
  });
}
