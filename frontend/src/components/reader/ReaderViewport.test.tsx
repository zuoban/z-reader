import { fireEvent, render, screen } from '@/test/render';
import { createRef } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { ReaderViewport } from '@/components/reader/ReaderViewport';
import { PRESET_STYLES } from '@/hooks/useReaderTheme';

const imageZoom = {
  zoomedImage: null,
  imageZoom: { scale: 1, x: 0, y: 0 },
  imageInteracting: false,
  imageZoomSurfaceRef: { current: null },
  handleImageOpen: vi.fn(),
  handleImageClose: vi.fn(),
  handleImageZoomIn: vi.fn(),
  handleImageZoomOut: vi.fn(),
  handleImageZoomReset: vi.fn(),
  handleImageSurfaceClick: vi.fn(),
  handleImageDoubleClick: vi.fn(),
  handleImagePointerDown: vi.fn(),
  handleImagePointerMove: vi.fn(),
  handleImagePointerEnd: vi.fn(),
} as unknown as Parameters<typeof ReaderViewport>[0]['imageZoom'];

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
    expect(screen.getByRole('button', { name: '上一页' })).toBeInTheDocument();
  });
});
