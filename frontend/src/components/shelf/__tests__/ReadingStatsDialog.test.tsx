import { afterEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@/test/render';
import { ReadingStatsDialog } from '@/components/shelf/ReadingStatsDialog';
import { localReadingDay } from '@/lib/reading-stats';

afterEach(() => vi.unstubAllGlobals());

it('separates recent calendar days from lifetime reading time', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    total_ms: 3_720_000,
    days: { [localReadingDay(new Date())]: 120_000, '2000-01-01': 3_600_000 },
    books: [
      { book_id: 'one', title: '红楼梦', duration_ms: 3_600_000 },
      { book_id: 'two', title: '', duration_ms: 120_000 },
    ],
  })));
  render(<ReadingStatsDialog onClose={vi.fn()} />);
  const daily = await screen.findByRole('list', { name: '每日阅读时长' });
  expect(within(daily).getAllByRole('listitem')).toHaveLength(7);
  expect(within(daily).getByText('今天').parentElement).toHaveTextContent('2 分钟');
  expect(screen.getByText('近 7 天').parentElement).toHaveTextContent('2 分钟');
  expect(screen.getByText('累计阅读 2 本').parentElement).toHaveTextContent('1 小时 2 分钟');
  expect(screen.getByText('红楼梦').parentElement).toHaveTextContent('1 小时');
  expect(screen.getByText('已移除的书籍')).toBeVisible();
});

it('allows retry after failure and distinguishes an empty library', async () => {
  vi.stubGlobal('fetch', vi.fn()
    .mockRejectedValueOnce(new TypeError('network'))
    .mockResolvedValueOnce(Response.json({ total_ms: 0, days: {}, books: [] })));
  render(<ReadingStatsDialog onClose={vi.fn()} />);
  expect(await screen.findByRole('alert')).toHaveTextContent('未能加载阅读统计');
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(await screen.findByText('还没有阅读记录')).toBeVisible();
});
