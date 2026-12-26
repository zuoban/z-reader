import { afterEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@/test/render';
import { PrivacyDialog } from './PrivacyDialog';

afterEach(() => vi.unstubAllGlobals());

it('shows verified backup state and clears only speech data across sessions', async () => {
  const request = vi.fn()
    .mockResolvedValueOnce(Response.json({
      valid: true, tts_provider: 'custom',
      backup: { enabled: true, last_success_unix: 1700000000, last_failure: 'permission' },
    }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', request);
  const remove = vi.fn().mockResolvedValue(true);
  vi.stubGlobal('caches', {
    keys: async () => ['z-reader-tts-audio-v1:old', 'offline-books', 'z-reader-tts-audio-v1:new'],
    delete: remove,
  });
  render(<PrivacyDialog onClose={vi.fn()} />);
  expect(await screen.findByText(/最近校验通过/)).toBeVisible();
  expect(screen.getByRole('alert')).toHaveTextContent('目录不可写');
  expect(screen.getByText(/自定义语音服务/)).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '清理语音缓存' }));
  expect(await screen.findByText(/已清理此浏览器/)).toBeVisible();
  expect(remove.mock.calls).toEqual([['z-reader-tts-audio-v1:old'], ['z-reader-tts-audio-v1:new']]);
  expect(request).toHaveBeenLastCalledWith('/api/library/tts-cache',
    expect.objectContaining({ method: 'DELETE' }));
});

it('allows cleanup after disabling speech and reports partial failure', async () => {
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(Response.json({ valid: true, tts_provider: 'disabled' }))
    .mockResolvedValueOnce(Response.json({ message: '正在合成语音' }, { status: 409 })));
  render(<PrivacyDialog onClose={vi.fn()} />);
  expect(await screen.findByText('已关闭')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '清理语音缓存' }));
  expect(await screen.findByText('正在合成语音')).toBeVisible();
});
