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

  const { pathname, search } = window.location;
  const key = `z-reader:lazy-reload:${JSON.stringify([buildUrl, pathname, search])}`;
  try {
    // React and the browser can both remember the rejected import in this document.
    if (sessionStorage.getItem(key)) return false;
    sessionStorage.setItem(key, '1');
  } catch {
    // A reload cannot be bounded when session storage is unavailable.
    return false;
  }

  window.location.reload();
  return true;
}
