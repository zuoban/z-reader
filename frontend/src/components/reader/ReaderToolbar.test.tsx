import { fireEvent, render, screen, waitFor, within } from '@/test/render';
import { describe, expect, it, vi } from 'vitest';

import { ReaderToolbar } from '@/components/reader/ReaderToolbar';
import { ReaderTTSControlTrigger } from '@/components/reader/ReaderTTSControlTrigger';
import { PRESET_STYLES } from '@/hooks/useReaderTheme';

const uiScheme = PRESET_STYLES.light;

const baseToolbarProps = {
  visible: true,
  bookTitle: '测试书籍',
  bookAuthor: '',
  tocOpen: false,
  onTocOpenChange: vi.fn(),
  bookmarksOpen: false,
  onBookmarksOpenChange: vi.fn(),
  canCreateBookmark: true,
  isSavingBookmark: false,
  onCreateBookmark: vi.fn(),
  onBack: vi.fn(),
  uiScheme,
  headerSafeAreaPaddingTop: '0px',
  themeSettingsOpen: false,
  onThemeSettingsOpenChange: vi.fn(),
  isFullscreen: false,
  onToggleFullscreen: vi.fn(),
};

describe('ReaderToolbar', () => {
  it('places the read-aloud control immediately before settings', () => {
    render(
      <ReaderToolbar
        {...baseToolbarProps}
        ttsControls={
          <button type="button">
            <span>朗读</span>
          </button>
        }
      />,
    );

    const desktopActions = document.querySelector('[data-reader-toolbar-actions="desktop"]');
    expect(desktopActions).toBeInTheDocument();

    const desktop = within(desktopActions as HTMLElement);
    const add = desktop.getByText('添加书签');
    const readAloud = desktop.getByText('朗读');
    const settings = screen.getByRole('button', { name: '字号与排版' });

    expect(add.compareDocumentPosition(readAloud)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(readAloud.compareDocumentPosition(settings)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it('keeps compact reader actions keyboard-accessible from the overflow trigger', async () => {
    const { container } = render(
      <ReaderToolbar
        {...baseToolbarProps}
        ttsControls={
          <button type="button">
            <span>朗读</span>
          </button>
        }
        mobileTtsControls={
          <button type="button">
            <span>朗读</span>
          </button>
        }
      />,
    );

    const moreButton = screen.getByTitle('更多阅读操作');
    expect(container.querySelector('[data-reader-toolbar-actions="desktop"]')).toHaveClass('hidden');

    fireEvent.click(moreButton);

    const mobileActions = screen.getByRole('dialog', { name: '阅读操作' });
    expect(within(mobileActions).queryByRole('button', { name: '目录' })).toBeNull();
    expect(screen.getByRole('button', { name: '目录' })).toHaveClass('reader-toolbar-toc');
    await waitFor(() => expect(within(mobileActions).getByRole('button', { name: '书签' })).toHaveFocus());

    fireEvent.keyDown(mobileActions, { key: 'Escape' });

    expect(screen.queryByRole('dialog', { name: '阅读操作' })).not.toBeInTheDocument();
    await waitFor(() => expect(moreButton).toHaveFocus());
  });

  it('blends the header into the paper background and renders icon-only toolbar buttons', () => {
    const props = {
      ...baseToolbarProps,
      bookTitle: '中国近代史',
      bookAuthor: '徐中约',
      uiScheme: { ...uiScheme, bg: '#f8f7f4', cardBg: '#ffffff' },
    };

    const { container } = render(<ReaderToolbar {...props} />);

    const header = container.querySelector('header.reader-chrome') as HTMLElement;
    expect(header.style.getPropertyValue('--reader-chrome-bg')).toBe('#f8f7f4');
    expect(header.style.getPropertyValue('--reader-chrome-menu-bg')).toBe('#ffffff');
    expect(screen.getByText('· 徐中约')).toBeInTheDocument();

    const desktop = within(
      document.querySelector('[data-reader-toolbar-actions="desktop"]') as HTMLElement,
    );
    expect(screen.getByRole('button', { name: '字号与排版' })).toHaveTextContent('Aa');
    expect(screen.getByRole('button', { name: '目录' })).toHaveTextContent(/^$/);
    expect(desktop.queryByRole('button', { name: '离线' })).not.toBeInTheDocument();
  });

  it('closes the mobile actions menu and makes the header inert when hidden', async () => {
    const props = {
      ...baseToolbarProps,
      isFullscreen: true,
    };

    const { container, rerender } = render(<ReaderToolbar {...props} />);
    fireEvent.click(screen.getByTitle('更多阅读操作'));
    const actions = screen.getByRole('dialog', { name: '阅读操作' });
    expect(await within(actions).findByRole('button', { name: '退出全屏' }))
      .toHaveAttribute('aria-pressed', 'true');

    rerender(<ReaderToolbar {...props} visible={false} />);

    const header = container.querySelector('header.reader-chrome') as HTMLElement;
    expect(header).toHaveAttribute('aria-hidden', 'true');
    expect(header).toHaveAttribute('inert');
    expect(screen.queryByRole('dialog', { name: '阅读操作' })).not.toBeInTheDocument();

    rerender(<ReaderToolbar {...props} visible />);
    expect(header).not.toHaveAttribute('aria-hidden');
    expect(header).not.toHaveAttribute('inert');
    expect(screen.queryByRole('dialog', { name: '阅读操作' })).not.toBeInTheDocument();
  });

  it('hides fullscreen actions when unsupported and supports arrow-key navigation in the mobile menu', async () => {
    render(
      <ReaderToolbar
        {...baseToolbarProps}
        isFullscreenSupported={false}
      />,
    );

    expect(screen.queryByRole('button', { name: /全屏/ })).not.toBeInTheDocument();

    fireEvent.click(screen.getByTitle('更多阅读操作'));
    const mobileActions = screen.getByRole('dialog', { name: '阅读操作' });
    const bookmarksButton = await within(mobileActions).findByRole('button', { name: '书签' });
    const addBookmarkButton = within(mobileActions).getByRole('button', { name: '添加书签' });

    await waitFor(() => expect(bookmarksButton).toHaveFocus());

    fireEvent.keyDown(mobileActions, { key: 'ArrowDown' });
    expect(addBookmarkButton).toHaveFocus();

    fireEvent.keyDown(mobileActions, { key: 'End' });
    expect(addBookmarkButton).toHaveFocus();

    fireEvent.keyDown(mobileActions, { key: 'ArrowDown' });
    expect(bookmarksButton).toHaveFocus();

    fireEvent.keyDown(mobileActions, { key: 'ArrowUp' });
    expect(addBookmarkButton).toHaveFocus();
  });

  it('marks the closed mobile menu inert, closes on document Escape and TTS open, and exposes settings dialog ARIA', () => {
    const onTocOpenChange = vi.fn();
    const onBookmarksOpenChange = vi.fn();
    const props = {
      ...baseToolbarProps,
      onTocOpenChange,
      onBookmarksOpenChange,
      ttsOpen: false,
    };

    const { container, rerender } = render(<ReaderToolbar {...props} />);

    const desktop = within(
      container.querySelector('[data-reader-toolbar-actions="desktop"]') as HTMLElement,
    );
    const settingsButton = screen.getByTitle('字号与排版');
    expect(settingsButton).toHaveAttribute('aria-expanded', 'false');
    expect(settingsButton).toHaveAttribute('aria-haspopup', 'dialog');

    const tocButton = screen.getByRole('button', { name: '目录' });
    expect(tocButton).toHaveAttribute('aria-expanded', 'false');
    expect(tocButton).toHaveAttribute('aria-haspopup', 'dialog');
    fireEvent.click(tocButton);
    expect(onTocOpenChange).toHaveBeenCalledWith(true);

    const bookmarksButton = desktop.getByTitle('书签');
    expect(bookmarksButton).toHaveAttribute('aria-expanded', 'false');
    expect(bookmarksButton).toHaveAttribute('aria-haspopup', 'dialog');
    fireEvent.click(bookmarksButton);
    expect(onBookmarksOpenChange).toHaveBeenCalledWith(true);

    const mobileMenu = container.querySelector('.reader-toolbar-menu') as HTMLElement;
    expect(mobileMenu).toHaveAttribute('inert');

    const moreButton = screen.getByTitle('更多阅读操作');
    fireEvent.click(moreButton);
    expect(mobileMenu).not.toHaveAttribute('inert');

    moreButton.focus();
    fireEvent.keyDown(moreButton, { key: 'Escape' });
    expect(mobileMenu).toHaveAttribute('inert');

    fireEvent.click(moreButton);
    expect(mobileMenu).not.toHaveAttribute('inert');
    rerender(<ReaderToolbar {...props} ttsOpen />);
    expect(mobileMenu).toHaveAttribute('inert');
  });

  it('closes the mobile menu on outside pointerdown without stealing focus back to the trigger', async () => {
    const { container } = render(<ReaderToolbar {...baseToolbarProps} />);

    const mobileMenu = container.querySelector('.reader-toolbar-menu') as HTMLElement;
    const moreButton = screen.getByTitle('更多阅读操作');
    const backButton = screen.getByRole('button', { name: '返回书库' });

    fireEvent.click(moreButton);
    expect(mobileMenu).not.toHaveAttribute('inert');

    backButton.focus();
    fireEvent.pointerDown(backButton);
    expect(mobileMenu).toHaveAttribute('inert');

    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve());
    });
    expect(backButton).toHaveFocus();
    expect(moreButton).not.toHaveFocus();
  });

  it('exposes in-book search directly on wider viewports and inside overflow on narrow screens', async () => {
    const onOpenSearch = vi.fn();
    const props = { ...baseToolbarProps, searchOpen: false, onOpenSearch };
    const { rerender } = render(<ReaderToolbar {...props} />);

    const search = screen.getByRole('button', { name: '书内搜索' });
    expect(search).toHaveAttribute('title', '书内搜索 (Ctrl/⌘+F)');
    expect(search).toHaveAttribute('aria-expanded', 'false');
    expect(search).toHaveAttribute('aria-haspopup', 'dialog');

    fireEvent.click(screen.getByTitle('更多阅读操作'));
    const actions = screen.getByRole('dialog', { name: '阅读操作' });
    expect(await within(actions).findByRole('button', { name: '书内搜索' })).toBeInTheDocument();
    fireEvent.click(search);
    expect(onOpenSearch).toHaveBeenCalledOnce();

    rerender(<ReaderToolbar {...props} searchOpen />);
    expect(search).toHaveAttribute('aria-expanded', 'true');
    expect(screen.queryByRole('dialog', { name: '阅读操作' })).not.toBeInTheDocument();
  });

  it('renders a live TTS dot on desktop-toolbar and status-bar triggers only while playing and ready', () => {
    const { container, rerender } = render(
      <>
        <ReaderTTSControlTrigger
          slot="desktop-toolbar"
          expanded={false}
          state="playing"
          uiScheme={uiScheme}
          onClick={vi.fn()}
        />
        <ReaderTTSControlTrigger
          slot="status-bar"
          expanded={false}
          state="playing"
          uiScheme={uiScheme}
          onClick={vi.fn()}
        />
      </>,
    );

    expect(container.querySelectorAll('.reader-tts-live-dot')).toHaveLength(2);

    rerender(
      <>
        <ReaderTTSControlTrigger
          slot="desktop-toolbar"
          expanded={false}
          state="stopped"
          uiScheme={uiScheme}
          onClick={vi.fn()}
        />
        <ReaderTTSControlTrigger
          slot="status-bar"
          expanded={false}
          state="playing"
          isLoading
          uiScheme={uiScheme}
          onClick={vi.fn()}
        />
      </>,
    );

    expect(container.querySelectorAll('.reader-tts-live-dot')).toHaveLength(0);
  });

  it('displays bookmark count badge and current-bookmarked state on desktop bookmark buttons', () => {
    const { container, rerender } = render(
      <ReaderToolbar
        {...baseToolbarProps}
        bookmarkCount={5}
        isCurrentBookmarked
      />,
    );

    const desktop = within(
      container.querySelector('[data-reader-toolbar-actions="desktop"]') as HTMLElement,
    );
    expect(desktop.getByTitle('书签')).toBeInTheDocument();
    expect(container.querySelector('[data-bookmark-count="5"]')).toHaveTextContent('5');
    expect(desktop.getByTitle('添加当前位置为书签')).toHaveAttribute('data-bookmarked', 'true');

    rerender(
      <ReaderToolbar
        {...baseToolbarProps}
        bookmarkCount={120}
        isCurrentBookmarked={false}
      />,
    );

    expect(container.querySelector('[data-bookmark-count="120"]')).toHaveTextContent('99+');
    expect(desktop.getByTitle('添加当前位置为书签')).not.toHaveAttribute('data-bookmarked');
  });

  it('distinguishes playing, paused, and stopped TTS trigger labels and accent state', () => {
    const { container, rerender } = render(
      <ReaderTTSControlTrigger
        slot="desktop-toolbar"
        expanded={false}
        state="playing"
        uiScheme={uiScheme}
        onClick={vi.fn()}
      />,
    );

    const playingBtn = screen.getByRole('button', { name: '朗读控制（正在播放）' });
    expect(playingBtn).toHaveAttribute('title', '朗读控制（正在播放）');
    expect(playingBtn).toHaveAttribute('data-reader-tts-active', 'true');
    expect(container.querySelectorAll('.reader-tts-live-dot')).toHaveLength(1);

    rerender(
      <ReaderTTSControlTrigger
        slot="desktop-toolbar"
        expanded={false}
        state="paused"
        uiScheme={uiScheme}
        onClick={vi.fn()}
      />,
    );

    const pausedBtn = screen.getByRole('button', { name: '朗读控制（已暂停）' });
    expect(pausedBtn).toHaveAttribute('title', '朗读控制（已暂停）');
    expect(pausedBtn).toHaveAttribute('data-reader-tts-active', 'true');
    expect(container.querySelectorAll('.reader-tts-live-dot')).toHaveLength(0);

    rerender(
      <ReaderTTSControlTrigger
        slot="desktop-toolbar"
        expanded={false}
        state="stopped"
        uiScheme={uiScheme}
        onClick={vi.fn()}
      />,
    );

    const stoppedBtn = screen.getByRole('button', { name: '朗读控制' });
    expect(stoppedBtn).toHaveAttribute('title', '朗读控制');
    expect(stoppedBtn).not.toHaveAttribute('data-reader-tts-active');
    expect(container.querySelectorAll('.reader-tts-live-dot')).toHaveLength(0);
  });

  it('mounts lazy overflow menu items on demand with full keyboard navigation, Escape focus return, and no nested buttons', async () => {
    const onOpenHistory = vi.fn();
    const onOpenShortcuts = vi.fn();
    const onOpenSearch = vi.fn();
    const { container } = render(
      <ReaderToolbar
        {...baseToolbarProps}
        onOpenHistory={onOpenHistory}
        onOpenShortcuts={onOpenShortcuts}
        onOpenSearch={onOpenSearch}
      />,
    );

    const moreButton = screen.getByRole('button', { name: '更多阅读操作' });
    expect(moreButton).toHaveClass('touch-manipulation', 'select-none');
    expect(container.querySelector('.reader-toolbar-menu button')).toBeNull();

    fireEvent.pointerEnter(moreButton);
    fireEvent.focus(moreButton);
    expect(screen.queryByRole('dialog', { name: '阅读操作' })).not.toBeInTheDocument();

    fireEvent.click(moreButton);
    const menu = screen.getByRole('dialog', { name: '阅读操作' });
    const searchItem = await within(menu).findByRole('button', { name: '书内搜索' });
    const historyItem = within(menu).getByRole('button', { name: '阅读历史' });
    const fullscreenItem = within(menu).getByRole('button', { name: '全屏' });
    const shortcutsItem = within(menu).getByRole('button', { name: '快捷键' });

    const menuButtons = within(menu).getAllByRole('button');
    expect(menuButtons.map((button) => button.textContent)).toEqual([
      '书内搜索',
      '书签',
      '添加书签',
      '阅读历史',
      '全屏',
      '快捷键',
    ]);
    expect(container.querySelector('button button')).toBeNull();

    await waitFor(() => expect(searchItem).toHaveFocus());
    fireEvent.keyDown(menu, { key: 'End' });
    expect(shortcutsItem).toHaveFocus();
    fireEvent.keyDown(menu, { key: 'ArrowUp' });
    expect(fullscreenItem).toHaveFocus();
    fireEvent.keyDown(menu, { key: 'ArrowUp' });
    expect(historyItem).toHaveFocus();
    fireEvent.keyDown(menu, { key: 'Home' });
    expect(searchItem).toHaveFocus();

    fireEvent.keyDown(menu, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: '阅读操作' })).not.toBeInTheDocument();
    await waitFor(() => expect(moreButton).toHaveFocus());
  });

  it('omits compact overflow entries on desktop viewports via local matchMedia hook', async () => {
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn((query: string) => ({
      matches: query === '(min-width: 64rem)' || query === '(min-width: 40rem)',
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    try {
      render(
        <ReaderToolbar
          {...baseToolbarProps}
          onOpenSearch={vi.fn()}
          onOpenHistory={vi.fn()}
          onOpenShortcuts={vi.fn()}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: '更多阅读操作' }));
      const menu = screen.getByRole('dialog', { name: '阅读操作' });
      const historyItem = await within(menu).findByRole('button', { name: '阅读历史' });
      await waitFor(() => expect(historyItem).toHaveFocus());
      expect(within(menu).queryByRole('button', { name: '书签' })).not.toBeInTheDocument();
      expect(within(menu).queryByRole('button', { name: '书内搜索' })).not.toBeInTheDocument();
      expect(within(menu).getByRole('button', { name: '全屏' })).toBeInTheDocument();
      expect(within(menu).getByRole('button', { name: '快捷键' })).toBeInTheDocument();
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it('returns focus synchronously on Escape without stealing focus from an immediately clicked sheet trigger', async () => {
    const onThemeSettingsOpenChange = vi.fn();
    const props = {
      ...baseToolbarProps,
      onThemeSettingsOpenChange,
      themeSettingsOpen: false,
    };

    const { rerender } = render(<ReaderToolbar {...props} />);
    const moreButton = screen.getByRole('button', { name: '更多阅读操作' });
    const aaButton = screen.getByRole('button', { name: '字号与排版' });

    fireEvent.click(moreButton);
    const menu = screen.getByRole('dialog', { name: '阅读操作' });
    const bookmarksItem = await within(menu).findByRole('button', { name: '书签' });
    await waitFor(() => expect(bookmarksItem).toHaveFocus());

    // Pressing Escape restores focus synchronously to the overflow trigger (no rAF race).
    fireEvent.keyDown(menu, { key: 'Escape' });
    expect(moreButton).toHaveFocus();

    // Immediately clicking 字号与排版 and opening the theme sheet must keep focus on 字号与排版
    // even after animation frames flush.
    fireEvent.click(aaButton);
    expect(onThemeSettingsOpenChange).toHaveBeenCalledWith(true);
    expect(aaButton).toHaveFocus();
    rerender(<ReaderToolbar {...props} themeSettingsOpen />);

    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
    expect(aaButton).toHaveFocus();
    expect(moreButton).not.toHaveFocus();

    // Closing an open overflow menu with Escape when focus already moved to another control
    // must not steal focus away from that control.
    rerender(<ReaderToolbar {...props} themeSettingsOpen={false} />);
    fireEvent.click(moreButton);
    const reopenedMenu = screen.getByRole('dialog', { name: '阅读操作' });
    await waitFor(() =>
      expect(within(reopenedMenu).getByRole('button', { name: '书签' })).toHaveFocus(),
    );

    aaButton.focus();
    fireEvent.keyDown(reopenedMenu, { key: 'Escape' });
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve());
    });
    expect(screen.queryByRole('dialog', { name: '阅读操作' })).not.toBeInTheDocument();
    expect(aaButton).toHaveFocus();
    expect(moreButton).not.toHaveFocus();
  });
});
