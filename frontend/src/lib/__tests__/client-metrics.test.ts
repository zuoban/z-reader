import { afterEach, expect, it, vi } from 'vitest';
import { authApi } from '@/lib/auth-api';
import { reportClientMetric, setClientMetricsEnabled, trackReaderRoute } from '@/lib/client-metrics';

afterEach(() => {
  setClientMetricsEnabled(false);
  trackReaderRoute(false);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('only reports after opt-in and ignores delivery failures without retrying', async () => {
  const send = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ valid: true }, { headers: { 'X-Reader-Metrics': '1' } }))
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(Response.json({ valid: true }));
  vi.stubGlobal('fetch', send);
  await reportClientMetric({ reader_open: true });
  expect(send).not.toHaveBeenCalled();
  await authApi.verify();
  await reportClientMetric({ reader_open: false });
  expect(send).toHaveBeenNthCalledWith(2, '/api/client-metrics', expect.objectContaining({
    method: 'POST', body: '{"reader_open":false}',
    credentials: 'same-origin', redirect: 'error', referrerPolicy: 'no-referrer',
  }));
  await authApi.verify();
  await reportClientMetric({ reader_open: true });
  expect(send).toHaveBeenCalledTimes(3);
});

it('times only the first successful initialization of an uninterrupted route', async () => {
  const send = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', send);
  const clock = vi.spyOn(performance, 'now').mockReturnValue(10);
  trackReaderRoute(true);
  setClientMetricsEnabled(true);
  clock.mockReturnValue(325.7);
  await reportClientMetric({ reader_open: true });
  await reportClientMetric({ reader_open: true });
  trackReaderRoute(true);
  await reportClientMetric({ reader_open: false });
  await reportClientMetric({ reader_open: true });
  trackReaderRoute(true);
  trackReaderRoute(false);
  await reportClientMetric({ reader_open: true });
  expect(send.mock.calls.map(([, init]) => init?.body)).toEqual([
    '{"reader_ready_ms":316}', '{"reader_open":true}', '{"reader_open":true}',
    '{"reader_open":false}', '{"reader_open":true}', '{"reader_open":true}',
  ]);
});

it('samples numeric reader events independently and drops offline or stale entries', () => {
  const send = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', send);
  const clock = vi.spyOn(performance, 'now').mockReturnValue(100);
  const entries = [
    { entryType: 'event', interactionId: 0, duration: 32 },
    { entryType: 'event', interactionId: 42, duration: 64, name: 'private' },
    { entryType: 'longtask', duration: 91.6 },
  ];
  let emit: (() => void) | undefined;
  const disconnect = vi.fn();
  vi.stubGlobal('PerformanceObserver', class {
    static supportedEntryTypes = ['event', 'longtask'];
    observe = vi.fn();
    disconnect = disconnect;
    constructor(callback: (list: { getEntries: () => typeof entries }) => void) {
      emit = () => callback({ getEntries: () => entries });
    }
  });
  trackReaderRoute(true);
  expect(emit).toBeUndefined();
  setClientMetricsEnabled(true);
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  emit?.();
  expect(send).not.toHaveBeenCalled();
  online.mockReturnValue(true);
  emit?.();
  emit?.();
  clock.mockReturnValue(30_100);
  emit?.();
  trackReaderRoute(false);
  expect(disconnect).toHaveBeenCalledOnce();
  clock.mockReturnValue(60_100);
  emit?.();
  expect(send.mock.calls.map(([, init]) => init?.body)).toEqual([
    '{"reader_interaction_ms":64}', '{"reader_long_task_ms":92}',
    '{"reader_interaction_ms":64}', '{"reader_long_task_ms":92}',
  ]);
});
