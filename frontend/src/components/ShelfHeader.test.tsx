import { MemoryRouter, Route, Routes } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@/test/render';
import { ShelfHeader } from '@/components/ShelfHeader';

const baseProps = {
  isOffline: false,
  appearance: 'system' as const,
  onAppearanceChange: vi.fn(),
};

describe('ShelfHeader', () => {
  it('shows logo, search, action and the appearance menu with logout when online', () => {
    const onAppearanceChange = vi.fn();
    const onLogout = vi.fn();

    render(
      <MemoryRouter>
        <ShelfHeader
          {...baseProps}
          onAppearanceChange={onAppearanceChange}
          onLogout={onLogout}
          search={<input type="search" aria-label="搜索书名或作者" />}
          action={<button type="button">上传书籍</button>}
        />
      </MemoryRouter>,
    );

    expect(screen.getByRole('banner')).toBeInTheDocument();
    expect(screen.queryByText('离线模式')).not.toBeInTheDocument();
    expect(screen.getByRole('searchbox', { name: '搜索书名或作者' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '上传书籍' })).toBeInTheDocument();

    const trigger = screen.getByRole('button', { name: '账户与外观' });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');

    expect(screen.getByRole('menuitemradio', { name: '跟随系统' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    fireEvent.click(screen.getByRole('menuitemradio', { name: '深色' }));
    expect(onAppearanceChange).toHaveBeenCalledWith('dark');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('menuitem', { name: '退出登录' }));
    expect(onLogout).toHaveBeenCalledOnce();
  });

  it('announces offline mode and keeps the appearance menu without logout', () => {
    render(
      <MemoryRouter>
        <ShelfHeader {...baseProps} isOffline appearance="dark" />
      </MemoryRouter>,
    );

    expect(screen.getByRole('status')).toHaveTextContent('离线模式');
    fireEvent.click(screen.getByRole('button', { name: '外观设置' }));
    expect(screen.getByRole('menuitemradio', { name: '深色' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    expect(screen.queryByRole('menuitem', { name: '退出登录' })).not.toBeInTheDocument();
  });

  it('navigates from the shelf to the home page when clicking the brand logo', () => {
    render(
      <MemoryRouter initialEntries={['/shelf']}>
        <Routes>
          <Route path="/shelf" element={<ShelfHeader {...baseProps} />} />
          <Route path="/" element={<h1>首页</h1>} />
        </Routes>
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole('link', { name: 'Z Reader，返回首页' }));
    expect(screen.getByRole('heading', { name: '首页' })).toBeInTheDocument();
  });
});
