import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_TIMEOUT } from '@/lib/config';
import { reportClientError } from '@/lib/error-reporting';
import { deferred } from '@/test/deferred';

describe('client error reports', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    history.replaceState(null, '', '/');
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('sends only coarse information and merges concurrent reports per source', async () => {
    history.replaceState(null, '', '/read/private-id?search=secret');
    const pending = deferred<Response>();
    const send = vi.fn<typeof fetch>().mockReturnValue(pending.promise);
    vi.stubGlobal('fetch', send);
    const first = reportClientError(new Error('private text'), 'ErrorBoundary');
    await reportClientError('second', 'ErrorBoundary');
    const other = reportClientError('third', 'window.onerror');
    expect(send).toHaveBeenCalledTimes(2);
    const [url, init] = send.mock.calls[0];
    expect(url).toBe('/api/client-errors');
    expect(init).toMatchObject({
      credentials: 'same-origin', redirect: 'error', referrerPolicy: 'no-referrer',
    });
    expect(JSON.parse(String(init?.body))).toEqual({
      message: 'Client error', component: 'ErrorBoundary', path: '/read/:id',
    });
    pending.resolve(new Response());
    await Promise.all([first, other]);
    await reportClientError('again', 'ErrorBoundary');
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('recovers after synchronous errors, rejection and timeout', async () => {
    vi.useFakeTimers();
    const send = vi.fn<typeof fetch>()
      .mockImplementationOnce(() => { throw new Error(); })
      .mockRejectedValueOnce(new Error())
      .mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('timeout')));
      }))
      .mockResolvedValue(new Response());
    vi.stubGlobal('fetch', send);
    const report = () => reportClientError('failure', 'unhandledrejection');
    await report();
    await report();
    const pending = report();
    await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT);
    await pending;
    await report();
    expect(send).toHaveBeenCalledTimes(4);
    expect(vi.getTimerCount()).toBe(0);
  });
});
