import { fireEvent, render, screen } from '@/test/render';
import { createRef } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { ReaderViewport } from '@/components/reader/ReaderViewport';
import { PRESET_STYLES } from '@/hooks/useReaderTheme';

const imageZoom = {
  zoomedImage: null,
  handleImageOpen: vi.fn(),
  handleImageClose: vi.fn(),
};

function renderViewport(
  overrides: Partial<Parameters<typeof ReaderViewport>[0]> = {},
) {
  const props = {
    containerRef: createRef<HTMLDivElement>(),
    loading: false,
    loadingMsg: '',
    loadingDetail: '',
    readerContentInsetTop: '3.25rem',
    statusBarReservedSpace: '2.75rem',
    uiScheme: PRESET_STYLES.light,
    isTouchReader: false,
    resumePromptVisible: false,
    resumePromptMessage: '',
    onResumeTTS: vi.fn(),
    imageZoom,
    shortcutsOpen: false,
    onShortcutsOpenChange: vi.fn(),
    overlayContainer: null,
    isFullscreenSupported: false,
    chromeVisible: true,
    onToggleChrome: vi.fn(),
    onRevealChrome: vi.fn(),
    onPrev: vi.fn(),
    onNext: vi.fn(),
    ...overrides,
  };
  const view = render(<ReaderViewport {...props} />);
  const frame = view.container.querySelector('.reader-page-frame') as HTMLElement;
  frame.getBoundingClientRect = () =>
    ({ left: 0, top: 0, width: 1000, height: 600, right: 1000, bottom: 600 }) as DOMRect;
  return { ...view, ...props, frame };
}

describe('ReaderViewport chrome reveal', () => {
  it('toggles the chrome when the center of the page is clicked', () => {
    const { frame, onToggleChrome } = renderViewport();

    fireEvent.click(frame, { clientX: 500, clientY: 200 });
    expect(onToggleChrome).toHaveBeenCalledTimes(1);
  });

  it('keeps the side zones free for paging and ignores interactive targets', () => {
    const { frame, onToggleChrome } = renderViewport();

    fireEvent.click(frame, { clientX: 40, clientY: 200 });
    fireEvent.click(frame, { clientX: 960, clientY: 200 });
    expect(onToggleChrome).not.toHaveBeenCalled();

    const link = document.createElement('a');
    link.href = '#note';
    frame.appendChild(link);
    fireEvent.click(link, { clientX: 500, clientY: 200 });
    expect(onToggleChrome).not.toHaveBeenCalled();
  });

  it('reveals the hidden chrome from the top hot zone for mouse pointers only', () => {
    const { container, onRevealChrome } = renderViewport({ chromeVisible: false });

    const zone = container.querySelector('[data-reader-chrome-hotzone="true"]') as HTMLElement;
    expect(zone).toBeInTheDocument();
    fireEvent.pointerMove(zone, { pointerType: 'touch', movementX: 4, movementY: 2 });
    expect(onRevealChrome).not.toHaveBeenCalled();
    fireEvent.pointerMove(zone, { pointerType: 'mouse', movementX: 0, movementY: 0 });
    expect(onRevealChrome).not.toHaveBeenCalled();
    fireEvent.pointerMove(zone, { pointerType: 'mouse', movementX: 4, movementY: 2 });
    expect(onRevealChrome).toHaveBeenCalledTimes(1);
  });

  it('has no hot zone while the chrome is visible', () => {
    const { container } = renderViewport({ chromeVisible: true });
    expect(container.querySelector('[data-reader-chrome-hotzone="true"]')).toBeNull();
    const prevButton = screen.getByRole('button', { name: '上一页' });
    expect(prevButton).toBeInTheDocument();
    expect(prevButton).toHaveClass('touch-manipulation', 'select-none');
  });

  it('applies touch-pan-y only for paginated touch reading', () => {
    const touchPaginated = renderViewport({ isTouchReader: true, flow: 'paginated' });
    expect(touchPaginated.frame).toHaveClass('touch-pan-y');
    touchPaginated.unmount();

    const touchScrolled = renderViewport({ isTouchReader: true, flow: 'scrolled' });
    expect(touchScrolled.frame).not.toHaveClass('touch-pan-y');
    touchScrolled.unmount();

    const desktopPaginated = renderViewport({ isTouchReader: false, flow: 'paginated' });
    expect(desktopPaginated.frame).not.toHaveClass('touch-pan-y');
  });

  it('does not turn the page or toggle chrome when tapping to clear an active text selection', () => {
    const { frame, onToggleChrome, onPrev, onNext } = renderViewport({
      isTouchReader: true,
      flow: 'paginated',
    });

    let selectedText = '一段已选中的文字';
    const getSelectionSpy = vi
      .spyOn(window, 'getSelection')
      .mockImplementation(() => ({ toString: () => selectedText }) as Selection);

    try {
      // Tap center to clear selection -> must not toggle chrome.
      fireEvent.pointerDown(frame, { clientX: 500, clientY: 200 });
      selectedText = '';
      fireEvent.click(frame, { clientX: 500, clientY: 200 });
      expect(onToggleChrome).not.toHaveBeenCalled();
      expect(onPrev).not.toHaveBeenCalled();
      expect(onNext).not.toHaveBeenCalled();

      // Tap right paging zone to clear selection -> must not turn page.
      selectedText = '另一段已选中的文字';
      fireEvent.pointerDown(frame, { clientX: 900, clientY: 200 });
      selectedText = '';
      fireEvent.click(frame, { clientX: 900, clientY: 200 });
      expect(onNext).not.toHaveBeenCalled();

      // Subsequent normal tap with no selection turns the page cleanly.
      fireEvent.pointerDown(frame, { clientX: 900, clientY: 200 });
      fireEvent.click(frame, { clientX: 900, clientY: 200 });
      expect(onNext).toHaveBeenCalledTimes(1);
    } finally {
      getSelectionSpy.mockRestore();
    }
  });

  it('suppresses synthetic click page turns immediately after a handled swipe', () => {
    const recent = renderViewport({
      isTouchReader: true,
      flow: 'paginated',
      wasRecentSwipe: () => true,
    });
    fireEvent.click(recent.frame, { clientX: 900, clientY: 200 });
    fireEvent.click(recent.frame, { clientX: 500, clientY: 200 });
    expect(recent.onNext).not.toHaveBeenCalled();
    expect(recent.onToggleChrome).not.toHaveBeenCalled();
    recent.unmount();

    const viaDataset = renderViewport({
      isTouchReader: true,
      flow: 'paginated',
    });
    viaDataset.container.dataset.readerLastSwipeAt = String(Date.now());
    fireEvent.click(viaDataset.frame, { clientX: 900, clientY: 200 });
    expect(viaDataset.onNext).not.toHaveBeenCalled();

    viaDataset.container.dataset.readerLastSwipeAt = String(Date.now() - 500);
    fireEvent.click(viaDataset.frame, { clientX: 900, clientY: 200 });
    expect(viaDataset.onNext).toHaveBeenCalledTimes(1);
  });
});
