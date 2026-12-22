import { MemoryRouter } from 'react-router';
import { fireEvent, render, screen } from '@/test/render';
import { describe, expect, it } from 'vitest';
import LandingPage from '@/app/page';
import NotFound from '@/app/not-found';

function renderPage(page: React.ReactElement) {
  return render(<MemoryRouter>{page}</MemoryRouter>);
}

describe('LandingPage', () => {
  it('exposes the hero heading, shelf entry points and appearance toggle', () => {
    renderPage(<LandingPage />);

    expect(screen.getByRole('heading', { level: 1, name: /Z Reader/ })).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: '进入书架' })[0]).toHaveAttribute('href', '/shelf');
    expect(screen.getByRole('link', { name: 'Z Reader 首页' })).toHaveAttribute('href', '/');
    expect(screen.getByRole('button', { name: '切换明暗外观' })).toBeInTheDocument();
  });

  it('keeps the reading-paper preview interactive', () => {
    renderPage(<LandingPage />);

    const paper = screen.getByRole('group', { name: '切换书页纸面' });
    const sepia = Array.from(paper.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('旧书')
    )!;
    fireEvent.click(sepia);
    expect(sepia).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('figure', { name: '书页排版与书架续读示例' })).toHaveAttribute(
      'data-paper',
      'sepia'
    );
  });
});

describe('NotFound', () => {
  it('offers a way back to the shelf and the landing page', () => {
    renderPage(<NotFound />);

    expect(screen.getByRole('heading', { name: '这一页暂未找到' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '前往我的书架' })).toHaveAttribute('href', '/shelf');
    expect(screen.getByRole('link', { name: '返回首页' })).toHaveAttribute('href', '/');
  });
});
