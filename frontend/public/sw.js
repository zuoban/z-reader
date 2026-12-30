const CACHE_NAME = 'z-reader-spa-dev';
const BUILD_ASSETS = [];
const READER_ASSETS = [];
const COPY_PREFIX = 'z-reader-copy-v1-';
const STATIC_ASSETS = ['/', '/login', '/manifest.json', '/theme-init.js', ...BUILD_ASSETS];
const STATIC_ASSET_SET = new Set(STATIC_ASSETS);
let cachePromise = null;

function getCache() {
  if (!cachePromise) {
    cachePromise = caches.open(CACHE_NAME).catch(err => {
      cachePromise = null;
      throw err;
    });
  }
  return cachePromise;
}
const BUNDLE = /^\/assets\/[\w.-]+-[\w-]{8}\.(?:js|css|woff2)$/;
const CONTENT_TYPES = {
  js: /^(?:application|text)\/javascript$/,
  css: /^text\/css$/,
  woff2: /^font\/woff2$/,
  json: /^application\/(?:manifest\+)?json$/,
  svg: /^image\/svg\+xml$/,
  png: /^image\/png$/,
};

function isPublicResponse(path, response) {
  if (response.status !== 200 || response.type !== 'basic' || response.redirected) return false;
  const control = response.headers.get('Cache-Control') ?? '';
  const vary = response.headers.get('Vary') ?? '';
  if (/\b(?:private|no-store)\b/i.test(control) || /(?:^|,)\s*(?:\*|cookie|authorization)\s*(?:,|$)/i.test(vary)) {
    return false;
  }
  const type = response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
  if (path === '/' || path === '/login') return type === 'text/html';
  return CONTENT_TYPES[path.split('.').pop()]?.test(type) === true;
}

async function installShell() {
  const entries = await Promise.all(STATIC_ASSETS.map(async path => {
    // Content-hashed assets under /assets/ are immutable, so reuse the browser HTTP
    // cache instead of downloading every JS/CSS bundle twice during first paint.
    const cacheMode = BUNDLE.test(path) ? 'default' : 'reload';
    const response = await fetch(path, { credentials: 'omit', redirect: 'error', cache: cacheMode });
    if (!isPublicResponse(path, response)) throw new Error(`Invalid offline asset: ${path}`);
    return { path, response };
  }));
  const cache = await getCache();
  await Promise.all(entries.map(({ path, response }) => cache.put(path, response)));
}

async function removeOldCaches() {
  const names = await caches.keys();
  const old = names.filter(name => name !== CACHE_NAME &&
    /^z-reader-(?:v\d+(?:\.\d+)*|spa-[a-f0-9]+)$/.test(name));
  await Promise.allSettled(old.map(name => caches.delete(name)));
}

async function cachedResponse(key) {
  try {
    const cache = await getCache();
    return await cache.match(key);
  } catch {
    return undefined;
  }
}

async function navigation(request) {
  try {
    return await fetch(request);
  } catch {
    return await cachedResponse('/') ?? new Response('Offline Content Unavailable', { status: 503 });
  }
}

async function storeAsset(request, response) {
  const copy = response.clone();
  const cache = await getCache();
  await cache.put(request, copy);
}

async function asset(event, path) {
  const { request } = event;
  const hit = await cachedResponse(request);
  if (hit) return hit;
  let response;
  try {
    response = await fetch(request);
  } catch {
    return new Response('Offline Asset Unavailable', { status: 503 });
  }
  if (isPublicResponse(path, response)) {
    event.waitUntil(storeAsset(request, response).catch(() => {}));
  }
  return response;
}

let preparingReader;
function prepareReader() {
  if (!preparingReader) {
    preparingReader = (async () => {
      const cache = await getCache();
      let cursor = 0;
      async function fill() {
        while (cursor < READER_ASSETS.length) {
          const path = READER_ASSETS[cursor++];
          if (await cache.match(path)) continue;
          const response = await fetch(path, { credentials: 'omit', redirect: 'error' });
          if (!isPublicResponse(path, response)) throw new Error('Invalid reader asset');
          await cache.put(path, response);
        }
      }
      await Promise.all(Array.from({ length: 4 }, fill));
    })().finally(() => { preparingReader = undefined; });
  }
  return preparingReader;
}

self.addEventListener('install', event => event.waitUntil((async () => {
  await installShell();
  // Prepare the next release before it replaces an offline-capable installation.
  if ((await caches.keys()).some(name => name.startsWith(COPY_PREFIX))) await prepareReader();
})()));

self.addEventListener('message', event => {
  if (event.data !== 'prepare-offline-reader' || !event.ports[0]) return;
  event.waitUntil(prepareReader().then(
    () => event.ports[0].postMessage(true), () => event.ports[0].postMessage(false),
  ));
});

self.addEventListener('activate', event => {
  event.waitUntil(removeOldCaches().catch(() => {}).then(() => self.clients.claim()));
});

self.addEventListener('fetch', event => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin ||
      request.headers.has('Authorization') || request.headers.has('Range') ||
      request.cache === 'no-store') return;

  const path = url.pathname;
  // Only serve subresources of explicitly downloaded copies. Never proxy an API request,
  // a navigation, executable content, or a request for the private manifest itself.
  if (request.destination === 'image' || request.destination === 'font') {
    const media = /^\/_zr_read\/([a-f0-9-]{36})\/media\//.exec(path);
    if (media) {
      event.respondWith(caches.match(request, { cacheName: COPY_PREFIX + media[1] })
        .then(hit => hit ?? new Response('', { status: 404 }))
        .catch(() => new Response('', { status: 503 })));
      return;
    }
  }
  if (request.mode === 'navigate') {
    if (/^\/(?:index\.html|login|shelf|read(?:er)?\/[^/]+)?\/*$/i.test(path)) {
      event.respondWith(navigation(request));
    }
    return;
  }
  if (url.search || path === '/' || path === '/login') return;
  if (STATIC_ASSET_SET.has(path) || BUNDLE.test(path)) {
    event.respondWith(asset(event, path));
  }
});
