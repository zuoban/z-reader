const CACHE_NAME = 'z-reader-spa-dev';
const BUILD_ASSETS = /* build:precache */ [];
const STATIC_ASSETS = [
  '/',
  '/login',
  '/manifest.json',
  '/icons/icon.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
];

// Network-First Strategy: Fetch from network first, fallback to a public cache.
async function networkFirst(request) {
  const cache = await caches.open(CACHE_NAME);
  const isNavigation = request.mode === 'navigate';

  try {
    const response = await fetch(request);
    // During a rollout the online document can reference a different build.
    // Keep the installed shell and its precached assets together for offline use.
    if (!isNavigation && response.status === 200 && response.type === 'basic') {
      cache.put(request, response.clone()).catch(() => {});
    }
    return response;
  } catch {
    const cachedResponse = await cache.match(isNavigation ? '/' : request);
    return cachedResponse ?? new Response('Offline Content Unavailable', { status: 503 });
  }
}

// Cache-First Strategy: Serve from cache instantly, fetch and store if missing
async function cacheFirst(request) {
  const cachedResponse = await caches.match(request);
  if (cachedResponse) {
    return cachedResponse;
  }

  const cache = await caches.open(CACHE_NAME);
  try {
    const response = await fetch(request);
    if (response && response.status === 200 && (response.type === 'basic' || response.type === 'cors')) {
      cache.put(request, response.clone()).catch(() => {});
    }
    return response;
  } catch {
    return new Response('Offline Asset Unavailable', { status: 503 });
  }
}

self.addEventListener('install', (event) => {
  // Let an existing worker keep serving its open documents until they close.
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll([...STATIC_ASSETS, ...BUILD_ASSETS]))
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((cacheNames) => Promise.all(
      cacheNames
        .filter((name) => name !== CACHE_NAME &&
          /^z-reader-(?:v\d+(?:\.\d+)*|spa-[a-f0-9]+)$/.test(name))
        .map((name) => caches.delete(name))
    )).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);

  // Only intercept same-origin GET requests
  if (request.method !== 'GET' || url.origin !== self.location.origin) {
    return;
  }

  // Keep content-hashed Vite bundles and fonts available offline.
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(cacheFirst(request));
    return;
  }

  // API responses and authenticated shelf views must skip shared Cache Storage
  // so revisiting always validates current library access.
  if (
    url.pathname === '/api' ||
    url.pathname.startsWith('/api/') ||
    ['/healthz', '/readyz', '/metrics', '/debug'].includes(url.pathname) ||
    url.pathname.startsWith('/debug/') ||
    url.pathname === '/shelf' ||
    url.pathname.startsWith('/shelf/')
  ) {
    return;
  }

  // Refresh the app shell and public assets when online.
  event.respondWith(networkFirst(request));
});
