import { createAbortController } from '@/lib/config';

type ClientErrorSource = 'ErrorBoundary' | 'window.onerror' | 'unhandledrejection';

const reporting = new Set<ClientErrorSource>();

// Reports carry coarse categories. Error details may include library content.
export async function reportClientError(error: unknown, component: ClientErrorSource) {
  if (import.meta.env.MODE === 'demo') return;
  if (typeof window === 'undefined' || reporting.has(component)) return;

  const path = window.location.pathname;
  let page: string | undefined;
  if (path.startsWith('/read/')) page = '/read/:id';
  else if (path === '/' || path === '/login' || path === '/shelf') page = path;
  const payload = { message: 'Client error', component, path: page };

  if (process.env.NODE_ENV !== 'production') {
    console.error('[client-error]', error);
  }

  const { controller, timeoutId } = createAbortController();
  reporting.add(component);
  try {
    await fetch('/api/client-errors', {
      method: 'POST',
      body: JSON.stringify(payload),
      credentials: 'same-origin',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal: controller.signal,
      keepalive: true,
      headers: { 'Content-Type': 'application/json' },
    });
  } catch {
    return;
  } finally {
    clearTimeout(timeoutId);
    reporting.delete(component);
  }
}
