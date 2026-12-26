import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { NotificationHost } from './NotificationHost';
import { toast } from '@/lib/toast';

afterEach(cleanup);

it('delivers concurrent first messages and dismisses a notification by id', async () => {
  render(<NotificationHost />);
  act(() => {
    toast.error('读取失败');
    toast.success('设置已保存', { id: 'saved' });
  });
  // Sonner collapses older messages until the front notification is dismissed.
  await waitFor(() => expect(screen.getByText('设置已保存')).toBeVisible(), { timeout: 5000 });
  act(() => { toast.dismiss('saved'); });
  await waitFor(() => expect(screen.queryByText('设置已保存')).toBeNull());
  expect(screen.getByText('读取失败')).toBeVisible();
});
