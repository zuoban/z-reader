import { useEffect } from 'react';

async function configureWorker() {
  const workers = navigator.serviceWorker;
  if (!workers) return;
  if (!import.meta.env.DEV) {
    await workers.register('/sw.js');
    return;
  }
  const registration = await workers.getRegistration('/');
  if (registration?.scope !== new URL('/', location.origin).href) return;
  const worker = registration.installing ?? registration.waiting ?? registration.active;
  if (worker?.scriptURL === new URL('/sw.js', location.origin).href) {
    await registration.unregister();
  }
}

export function ServiceWorkerRegistration() {
  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (active) void configureWorker().catch(() => {});
    });
    return () => { active = false; };
  }, []);

  return null;
}
