import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Bookmark } from '@/lib/api';
import { observeAnnotations } from '../annotations';

describe('observeAnnotations repaint stability', () => {
  const originalResizeObserver = globalThis.ResizeObserver;

  afterEach(() => {
    globalThis.ResizeObserver = originalResizeObserver;
    vi.restoreAllMocks();
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  it('reuses connected mark nodes across ResizeObserver and DOM repaints without detaching them', async () => {
    vi.useFakeTimers();

    const resizeObserverState: { notify?: () => void } = {};
    class MockResizeObserver {
      private readonly cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
      }
      observe() {
        resizeObserverState.notify = () => this.cb([], this as unknown as ResizeObserver);
      }
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;

    const host = document.createElement('div');
    host.dataset.zrReader = 'paged';
    host.dataset.zrPages = '1';
    host.innerHTML = `
      <div class="zr-pdf-scroll">
        <div class="zr-pdf-page" data-page-index="0">
          <div class="zr-pdf-text-layer">
            <span data-zr-block="0">Hello PDF Page 1</span>
          </div>
        </div>
      </div>
    `;
    document.body.append(host);

    const scroll = host.querySelector<HTMLElement>('.zr-pdf-scroll')!;
    const page = host.querySelector<HTMLElement>('.zr-pdf-page')!;
    const span = host.querySelector<HTMLElement>('span[data-zr-block="0"]')!;

    let surfaceWidth = 390;
    let spanLeft = 36;
    const spanRectSpy = vi.spyOn(span, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(spanLeft, 80, 180, 24),
    );
    vi.spyOn(page, 'getBoundingClientRect').mockReturnValue(new DOMRect(12, 16, 366, 474));
    vi.spyOn(scroll, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(0, 0, surfaceWidth, 844),
    );

    const bookmark: Bookmark = {
      id: 'bm-pdf-1',
      book_id: 'book-pdf-1',
      user_id: 'reader',
      cfi: 'zr:v1:page=0&blk=0&off=0&epage=0&eblk=0&eoff=16',
      quote: 'Hello PDF Page 1',
      mark: 'blue',
      percentage: 0,
      created_at: '',
    };

    const cleanup = observeAnnotations(host, [bookmark]);
    try {
      vi.advanceTimersToNextFrame();
      const firstLayer = page.querySelector<HTMLElement>('.zr-annotation-layer');
      const firstMark = page.querySelector<HTMLElement>('[data-zr-mark="blue"]');
      expect(firstLayer).not.toBeNull();
      expect(firstMark).not.toBeNull();
      expect(firstMark).toHaveStyle({ left: '24px', top: '64px', width: '180px', height: '24px' });

      // Initial ResizeObserver delivery at the same surface dimensions must not schedule a
      // redundant repaint or detach the existing mark element.
      const callsBeforeSameSize = spanRectSpy.mock.calls.length;
      resizeObserverState.notify?.();
      vi.advanceTimersToNextFrame();
      expect(spanRectSpy.mock.calls.length).toBe(callsBeforeSameSize);
      expect(page.querySelector('.zr-annotation-layer')).toBe(firstLayer);
      expect(page.querySelector('[data-zr-mark="blue"]')).toBe(firstMark);
      expect(firstMark?.isConnected).toBe(true);

      // A real layout change (resize + moved span) updates geometry in place on the SAME DOM node.
      surfaceWidth = 420;
      spanLeft = 52;
      resizeObserverState.notify?.();
      vi.advanceTimersToNextFrame();
      expect(page.querySelector('.zr-annotation-layer')).toBe(firstLayer);
      expect(page.querySelector('[data-zr-mark="blue"]')).toBe(firstMark);
      expect(firstMark?.isConnected).toBe(true);
      expect(firstMark).toHaveStyle({ left: '40px', top: '64px', width: '180px', height: '24px' });

      // A DOM mutation inside .zr-pdf-scroll also reconciles in place without detaching.
      spanLeft = 60;
      span.style.letterSpacing = '0.5px';
      await Promise.resolve();
      vi.advanceTimersToNextFrame();
      expect(page.querySelector('[data-zr-mark="blue"]')).toBe(firstMark);
      expect(firstMark?.isConnected).toBe(true);
      expect(firstMark).toHaveStyle({ left: '48px' });
    } finally {
      cleanup?.();
    }
    expect(page.querySelector('[data-zr-mark="blue"]')).toBeNull();
  });
});
