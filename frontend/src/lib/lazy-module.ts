import { lazy, type ComponentType } from 'react';

export class LazyLoadError extends Error {
  constructor(cause: unknown) {
    super('Could not load a deferred application module', { cause });
    this.name = 'LazyLoadError';
  }
}

export function lazyModule<Props extends object>(
  load: () => Promise<{ default: ComponentType<Props> }>,
) {
  return lazy(async () => {
    try {
      return await load();
    } catch (error) {
      throw new LazyLoadError(error);
    }
  });
}

export function reloadAfterLazyLoadFailure(buildUrl: string): boolean {
  if (!navigator.onLine) return false;

  const { pathname, origin } = window.location;
  const route = pathname.split('/', 2)[1]?.toLowerCase();
  const group = ['', 'read', 'shelf', 'login'].includes(route) ? route : 'other';
  const key = `z-reader:lazy-reload:${group}`;
  try {
    const build = new URL(buildUrl, origin).pathname;
    if (sessionStorage.getItem(key) === build) return false;
    sessionStorage.setItem(key, build);
    window.location.reload();
    return true;
  } catch {
    return false;
  }
}
