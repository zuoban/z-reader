import { afterEach, expect, it, vi } from 'vitest';
import { reloadAfterLazyLoadFailure } from '@/lib/lazy-module';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  sessionStorage.clear();
});

function installLocation() {
  const location = {
    origin: 'https://reader.test', pathname: '/read/private-id', search: '?query=secret',
    reload: vi.fn(),
  };
  vi.stubGlobal('window', { location });
  return location;
}

it('bounds reloads by route and build without recording book IDs, queries or fragments', () => {
  const location = installLocation();
  const build = '/assets/index-01234567.js?token=private#private';
  expect(reloadAfterLazyLoadFailure(build)).toBe(true);
  location.pathname = '/READ/another';
  expect(reloadAfterLazyLoadFailure(build)).toBe(false);
  location.pathname = '/shelf';
  expect(reloadAfterLazyLoadFailure(build)).toBe(true);
  expect(reloadAfterLazyLoadFailure('/assets/index-abcdefgh.js')).toBe(true);
  expect(location.reload).toHaveBeenCalledTimes(3);
  expect({ ...sessionStorage }).toEqual({
    'z-reader:lazy-reload:read': '/assets/index-01234567.js',
    'z-reader:lazy-reload:shelf': '/assets/index-abcdefgh.js',
  });
});

it('does not throw when storage or navigation is blocked, and skips offline reloads', () => {
  const location = installLocation();
  vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => { throw new Error('full'); });
  expect(reloadAfterLazyLoadFailure('/index.js')).toBe(false);
  expect(location.reload).not.toHaveBeenCalled();
  location.reload.mockImplementationOnce(() => { throw new Error('blocked'); });
  expect(reloadAfterLazyLoadFailure('/index.js')).toBe(false);
  vi.stubGlobal('navigator', { onLine: false });
  expect(reloadAfterLazyLoadFailure('/index2.js')).toBe(false);
  expect(location.reload).toHaveBeenCalledOnce();
});
