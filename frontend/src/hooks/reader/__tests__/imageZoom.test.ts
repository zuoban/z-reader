import { describe, expect, it, vi } from 'vitest';
import { bindImageZoomRoot } from '../imageZoom';

describe('bindImageZoomRoot', () => {
  it('marks images interactive and opens zoom on click inside Shadow DOM', () => {
    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <figure>
        <img src="/api/books/1/resources/cover.png" alt="Cover illustration" />
        <img alt="No source" />
      </figure>
    `;
    document.body.appendChild(host);

    const onOpen = vi.fn();
    const cleanup = bindImageZoomRoot(shadow, () => onOpen);
    const img = shadow.querySelector('img[src]') as HTMLImageElement;
    expect(img.getAttribute('data-reader-interactive')).toBe('true');
    expect(img.getAttribute('style')).toContain('cursor: zoom-in');

    img.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledWith({
      src: expect.stringContaining('/api/books/1/resources/cover.png'),
      alt: 'Cover illustration',
    });

    // Image without src does not trigger open
    const emptyImg = shadow.querySelectorAll('img')[1];
    emptyImg.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
    expect(onOpen).toHaveBeenCalledTimes(1);

    cleanup?.();
    img.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
    expect(onOpen).toHaveBeenCalledTimes(1);
    host.remove();
  });

  it('handles pointer tap vs drag suppression and SVG image href', () => {
    const container = document.createElement('div');
    container.innerHTML = `
      <svg><image href="/api/books/1/resources/fig.svg" aria-label="Diagram" /></svg>
    `;
    document.body.appendChild(container);
    const onOpen = vi.fn();
    const cleanup = bindImageZoomRoot(container, () => onOpen);
    const svgImage = container.querySelector('image')!;

    // Pointer drag > 8px suppresses click
    const down = new MouseEvent('pointerdown', { bubbles: true, clientX: 10, clientY: 10 });
    const up = new MouseEvent('pointerup', { bubbles: true, clientX: 40, clientY: 10 });
    svgImage.dispatchEvent(down);
    svgImage.dispatchEvent(up);
    svgImage.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    expect(onOpen).not.toHaveBeenCalled();

    // Short pointer tap opens once and suppresses follow-up synthetic click
    svgImage.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 10, clientY: 10 }));
    svgImage.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, clientX: 12, clientY: 11 }));
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledWith({
      src: expect.stringContaining('/api/books/1/resources/fig.svg'),
      alt: 'Diagram',
    });
    svgImage.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    expect(onOpen).toHaveBeenCalledTimes(1);

    cleanup?.();
    container.remove();
  });
});
