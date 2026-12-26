import { useRef } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@/test/render';
import { ShelfSearch } from '@/components/shelf/ShelfSearch';
import { ShelfUserMenu } from '@/components/shelf/ShelfUserMenu';

function SearchHarness({ onChange, text = '' }: { onChange: (value: string) => void; text?: string }) {
  const openRef = useRef<(() => void) | null>(null);
  return (
    <>
      <button type="button" onClick={() => openRef.current?.()}>
        open
      </button>
      <ShelfSearch searchText={text} openSearchRef={openRef} onSearchTextChange={onChange} />
    </>
  );
}

describe('ShelfSearch', () => {
  it('reports typed text and clears with Escape or the clear button', () => {
    const onChange = vi.fn();
    const { rerender } = render(<SearchHarness onChange={onChange} />);

    const input = screen.getByRole('searchbox', { name: '搜索书名或作者' });
    fireEvent.change(input, { target: { value: '红楼' } });
    expect(onChange).toHaveBeenCalledWith('红楼');

    rerender(<SearchHarness onChange={onChange} text="红楼" />);
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(onChange).toHaveBeenLastCalledWith('');

    fireEvent.click(screen.getByRole('button', { name: '清除搜索' }));
    expect(onChange).toHaveBeenLastCalledWith('');
  });

  it('opens and focuses through the shared shortcut ref and the mobile trigger', async () => {
    render(<SearchHarness onChange={vi.fn()} />);
    const input = screen.getByRole('searchbox', { name: '搜索书名或作者' });
    const trigger = screen.getByRole('button', { name: '搜索书架' });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(screen.getByRole('button', { name: 'open' }));
    await waitFor(() => expect(input).toHaveFocus());
    expect(trigger).toHaveAttribute('aria-expanded', 'true');

    fireEvent.keyDown(input, { key: 'Escape' });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await waitFor(() => expect(trigger).toHaveFocus());
  });
});

describe('ShelfUserMenu', () => {
  it('moves focus through items with the keyboard and restores it on Escape', async () => {
    render(<ShelfUserMenu appearance="light" onAppearanceChange={vi.fn()} onLogout={vi.fn()} />);
    const trigger = screen.getByRole('button', { name: '账户与外观' });

    fireEvent.click(trigger);
    const light = screen.getByRole('menuitemradio', { name: '浅色' });
    await waitFor(() => expect(light).toHaveFocus());

    fireEvent.keyDown(light, { key: 'ArrowDown' });
    expect(screen.getByRole('menuitemradio', { name: '深色' })).toHaveFocus();
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowDown' });
    expect(screen.getByRole('menuitem', { name: '退出登录' })).toHaveFocus();
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowDown' });
    expect(screen.getByRole('menuitem', { name: 'English' })).toHaveFocus();
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowDown' });
    expect(screen.getByRole('menuitemradio', { name: '跟随系统' })).toHaveFocus();

    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Escape' });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it('closes when pressing outside the menu', () => {
    render(<ShelfUserMenu appearance="system" onAppearanceChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '外观设置' }));
    expect(screen.getByRole('menu')).toBeInTheDocument();

    act(() => {
      document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });
});
