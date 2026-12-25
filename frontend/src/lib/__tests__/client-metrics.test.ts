import { afterEach, expect, it, vi } from 'vitest';
import { authApi } from '@/lib/auth-api';
import { reportClientMetric, setClientMetricsEnabled } from '@/lib/client-metrics';

afterEach(() => {
  setClientMetricsEnabled(false);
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
