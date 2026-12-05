import { MemoryRouter, Route, Routes } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@/test/render';
import { ShelfHeader } from '@/components/ShelfHeader';

describe('ShelfHeader', () => {
  it('renders theme and logout settings when online', () => {
    const onToggleTheme = vi.fn();
    const onLogout = vi.fn();

    render(
      <MemoryRouter>
        <ShelfHeader
          isOffline={false}
          isDark={false}
          onToggleTheme={onToggleTheme}
          onLogout={onLogout}
        />
      </MemoryRouter>,
    );

    expect(screen.queryByText('离线模式')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '书架设置' }));
    expect(screen.getByRole('menu')).toBeVisible();
    fireEvent.click(screen.getByRole('menuitem', { name: '暗色模式' }));
    expect(onToggleTheme).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole('button', { name: '书架设置' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '退出登录' }));
    expect(onLogout).toHaveBeenCalledOnce();
  });

  it('announces offline mode and offers theme settings', () => {
    render(
      <MemoryRouter>
        <ShelfHeader isOffline isDark onToggleTheme={vi.fn()} />
      </MemoryRouter>,
    );

    expect(screen.getByRole('status')).toHaveTextContent('离线模式');

    fireEvent.click(screen.getByRole('button', { name: '书架设置' }));
    expect(screen.getByRole('menuitem', { name: '亮色模式' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: '退出登录' })).not.toBeInTheDocument();
  });

  it('navigates from the shelf to the home page when clicking the brand logo', () => {
    render(
      <MemoryRouter initialEntries={['/shelf']}>
        <Routes>
          <Route
            path="/shelf"
            element={<ShelfHeader isOffline={false} isDark={false} onToggleTheme={vi.fn()} />}
          />
          <Route path="/" element={<h1>首页</h1>} />
        </Routes>
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole('link', { name: 'Z Reader，返回首页' }));
    expect(screen.getByRole('heading', { name: '首页' })).toBeInTheDocument();
  });
});
