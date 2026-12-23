import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import budget from '../../../performance-budget.json';

const origin = 'https://reader.test';
const chunk = '/assets/app-abc_1-23.js';
const source = readFileSync('public/sw.js', 'utf8').replace(
  'const BUILD_ASSETS = [];', `const BUILD_ASSETS = ["${chunk}", "/icons/icon.svg"];`,
);

function publicResponse(type = 'text/javascript', init: ResponseInit = {}) {
  const response = new Response('asset', init);
  response.headers.set('Content-Type', type);
  Object.defineProperty(response, 'type', { value: 'basic', configurable: true });
  return response;
}

function worker() {
  const handlers = new Map<string, (event: unknown) => void>();
  const cache = {
    match: vi.fn<Cache['match']>().mockResolvedValue(undefined),
    put: vi.fn<Cache['put']>().mockResolvedValue(undefined),
  };
  const caches = {
    open: vi.fn().mockResolvedValue(cache),
    keys: vi.fn().mockResolvedValue([]),
    delete: vi.fn().mockResolvedValue(true),
  };
  const claim = vi.fn();
  const skipWaiting = vi.fn();
  const network = vi.fn<typeof fetch>().mockRejectedValue(new Error('offline'));
  runInNewContext(source, {
    URL, Response, caches, fetch: network,
    self: {
      location: { origin }, addEventListener: handlers.set.bind(handlers),
      clients: { claim }, skipWaiting,
    },
  });
  const tasks: Promise<void>[] = [];
  const waitUntil = (task: Promise<void>) => tasks.push(task);
  const dispatch = (name: string) => {
    handlers.get(name)!({ waitUntil });
    return Promise.all(tasks);
  };
  function request(path: string, init: RequestInit = {}) {
    const respondWith = vi.fn<(response: Promise<Response>) => void>();
    handlers.get('fetch')!({
      request: {
        url: new URL(path, origin).href, method: 'GET', ...init, headers: new Headers(init.headers),
      },
      respondWith, waitUntil,
    });
    return respondWith.mock.calls[0]?.[0];
  }
  return { request, cache, caches, network, tasks, dispatch, claim, skipWaiting };
}

describe('shared cache boundaries', () => {
  it('leaves private, diagnostic and unknown URLs to the browser', () => {
    const { request } = worker();
    for (const path of [
      '/api', '/api/books', '/API/auth', '/%61pi/books', '/shelf/1', '/SHELF/1', '/s%68elf',
      '/debug/pprof', '/metrics', '/healthz', '/readyz', '/private', '/assets/unversioned.js',
      `/assets/nested${chunk}`, `https://other.test${chunk}`,
    ]) {
      expect(request(path), path).toBeUndefined();
      expect(request(path, { mode: 'navigate' }), path).toBeUndefined();
    }
    expect(request('/')).toBeUndefined();
    expect(request('/login')).toBeUndefined();
    expect(request('/shelf')).toBeUndefined();
    expect(request(`${chunk}?key=secret`)).toBeUndefined();
    expect(request('/manifest.json?key=secret')).toBeUndefined();
    expect(request(chunk, { method: 'POST' })).toBeUndefined();
    expect(request(chunk, { cache: 'no-store' })).toBeUndefined();
    expect(request(chunk, { headers: { Range: 'bytes=1-3' } })).toBeUndefined();
    expect(request(chunk, { headers: { Authorization: 'test' } })).toBeUndefined();
  });

  it('uses only this release for static hits and never contacts the network on a hit', async () => {
    const { request, cache, caches, network } = worker();
    const hit = publicResponse();
    cache.match.mockResolvedValue(hit);
    for (const path of [chunk, '/assets/font-12345678.woff2', '/manifest.json']) {
      await expect(request(path)).resolves.toBe(hit);
    }
    expect(caches.open).toHaveBeenCalledWith('z-reader-spa-dev');
    expect(network).not.toHaveBeenCalled();
  });

  it('keeps online navigations independent of storage and only falls back to the shell', async () => {
    const { request, cache, caches, network } = worker();
    const online = new Response('denied', { status: 401 });
    network.mockResolvedValueOnce(online);
    const navigate = { mode: 'navigate' } as const;
    await expect(request('/login', navigate)).resolves.toBe(online);
    network.mockResolvedValueOnce(online);
    await expect(request('/shelf', navigate)).resolves.toBe(online);
    expect(caches.open).not.toHaveBeenCalled();
    const shell = publicResponse('text/html');
    cache.match.mockResolvedValueOnce(shell);
    await expect(request('/shelf', navigate)).resolves.toBe(shell);
    cache.match.mockResolvedValueOnce(shell);
    await expect(request('/read/1?layout=native', navigate)).resolves.toBe(shell);
    expect(cache.match).toHaveBeenCalledWith('/');
    await expect(request('/reader/1', navigate)).resolves.toMatchObject({ status: 503 });
    caches.open.mockRejectedValue(new Error('denied'));
    await expect(request('/', navigate)).resolves.toMatchObject({ status: 503 });
    await expect(request(chunk)).resolves.toMatchObject({ status: 503 });
    expect(cache.put).not.toHaveBeenCalled();
  });

  it('retains the response across lookup, quota and cloning failures', async () => {
    const { request, cache, caches, network, tasks } = worker();
    const response = publicResponse();
    network.mockResolvedValue(response);
    caches.open.mockRejectedValueOnce(new Error('blocked'));
    cache.put.mockRejectedValue(new Error('quota'));
    await expect(request(chunk)).resolves.toBe(response);
    expect(tasks).toHaveLength(1);
    await Promise.all(tasks);
    expect(cache.put).toHaveBeenCalledOnce();
    cache.match.mockRejectedValue(new Error('lookup'));
    vi.spyOn(response, 'clone').mockImplementation(() => { throw new Error('locked'); });
    await expect(request(chunk)).resolves.toBe(response);
    await Promise.all(tasks);
    expect(cache.put).toHaveBeenCalledOnce();
  });

  it('does not save partial, private, redirected or mislabelled responses', async () => {
    const { request, network, tasks, cache } = worker();
    const redirected = publicResponse();
    Object.defineProperty(redirected, 'redirected', { value: true });
    const opaque = publicResponse();
    Object.defineProperty(opaque, 'type', { value: 'opaque' });
    for (const response of [
      redirected, opaque, publicResponse('text/html'), publicResponse(undefined, { status: 206 }),
      publicResponse(undefined, { headers: { 'cache-control': 'max-age=10, Private' } }),
      publicResponse(undefined, { headers: { 'cache-control': 'no-store' } }),
      publicResponse(undefined, { headers: { vary: '*' } }),
      publicResponse(undefined, { headers: { vary: 'Accept-Encoding, Cookie' } }),
    ]) {
      network.mockResolvedValueOnce(response);
      await expect(request(chunk)).resolves.toBe(response);
    }
    expect(tasks).toHaveLength(0);
    expect(cache.put).not.toHaveBeenCalled();
  });
});

function shellResponse(path: RequestInfo | URL) {
  if (path === chunk || path === '/theme-init.js') return publicResponse();
  if (path === '/icons/icon.svg') return publicResponse('image/svg+xml');
  return publicResponse(path === '/manifest.json' ? 'application/json' : 'text/html');
}

describe('worker lifecycle', () => {
  it('prepares the public offline shell without taking over existing documents', async () => {
    const { dispatch, network, cache, skipWaiting } = worker();
    network.mockImplementation(async path => shellResponse(path));
    await dispatch('install');
    const paths = cache.put.mock.calls.map(([path]) => path);
    expect(paths).toEqual(expect.arrayContaining([...budget.offline.staticShellRoutes, chunk]));
    expect(paths).not.toContain('/shelf');
    expect(budget.offline.minHitRate).toBeGreaterThanOrEqual(0.8);
    expect(network).toHaveBeenCalledWith('/', {
      credentials: 'omit', redirect: 'error', cache: 'reload',
    });
    expect(skipWaiting).not.toHaveBeenCalled();
  });

  it('rejects a fallback HTML page in place of a script before writing anything', async () => {
    const { dispatch, network, cache } = worker();
    network.mockImplementation(async path => path === chunk
      ? publicResponse('text/html') : shellResponse(path));
    await expect(dispatch('install')).rejects.toThrow(`Invalid offline asset: ${chunk}`);
    expect(cache.put).not.toHaveBeenCalled();
  });

  it('only removes obsolete reader caches and claims clients even if cleanup fails', async () => {
    const { dispatch, caches, claim } = worker();
    caches.keys.mockResolvedValueOnce(['z-reader-v1.2', 'other', 'z-reader-spa-dev', 'z-reader-spa-abc']);
    caches.delete.mockRejectedValueOnce(new Error('denied'));
    await dispatch('activate');
    expect(caches.delete.mock.calls.flat()).toEqual(['z-reader-v1.2', 'z-reader-spa-abc']);
    caches.keys.mockRejectedValueOnce(new Error('disabled'));
    await dispatch('activate');
    expect(claim).toHaveBeenCalledTimes(2);
  });
});
