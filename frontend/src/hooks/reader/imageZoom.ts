import type { ReaderZoomImage } from './types';

export function bindImageZoomRoot(
  root: Document | ShadowRoot | HTMLElement,
  getOnImageOpen: () => ((image: ReaderZoomImage) => void) | undefined,
): (() => void) | undefined {
  const ownerDoc = root instanceof Document ? root : root.ownerDocument;
  const docWindow = ownerDoc?.defaultView;
  if (!ownerDoc || !docWindow) return;

  const images = Array.from(root.querySelectorAll<Element>('img, image'));

  images.forEach((image) => {
    image.setAttribute('data-reader-interactive', 'true');
    const style = image.getAttribute('style') ?? '';
    if (!style.includes('cursor: zoom-in')) {
      image.setAttribute('style', `${style ? `${style}; ` : ''}cursor: zoom-in;`);
    }
  });

  const getZoomImage = (event: Event): ReaderZoomImage | null => {
    const rawTarget = (typeof event.composedPath === 'function' ? event.composedPath()[0] : event.target) ?? event.target;
    if (!(rawTarget instanceof docWindow.Element)) return null;
    const image = rawTarget.closest('img, image');
    if (!image) return null;

    const src =
      image instanceof docWindow.HTMLImageElement
        ? image.currentSrc || image.src
        : image.getAttribute('href') || image.getAttribute('xlink:href') || '';

    if (!src) return null;

    const alt =
      image instanceof docWindow.HTMLImageElement
        ? image.alt
        : image.getAttribute('aria-label') || image.getAttribute('title') || '';

    let resolvedSrc: string;
    try {
      resolvedSrc = new URL(src, ownerDoc.baseURI).toString();
    } catch {
      return null;
    }

    return {
      src: resolvedSrc,
      alt,
    };
  };

  const openImage = (event: Event): boolean => {
    const image = getZoomImage(event);
    if (!image) return false;

    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    getOnImageOpen()?.(image);
    return true;
  };

  let pointerStart: { x: number; y: number } | null = null;
  let suppressClickMode: 'none' | 'handled' | 'dragged' = 'none';
  let suppressClickTimer: ReturnType<typeof setTimeout> | null = null;

  const clearSuppressedClick = () => {
    suppressClickMode = 'none';
    if (suppressClickTimer !== null) {
      clearTimeout(suppressClickTimer);
      suppressClickTimer = null;
    }
  };

  const suppressNextClick = (mode: 'handled' | 'dragged') => {
    clearSuppressedClick();
    suppressClickMode = mode;
    suppressClickTimer = setTimeout(() => {
      suppressClickMode = 'none';
      suppressClickTimer = null;
    }, 400);
  };

  const handlePointerDown = (event: Event) => {
    const pe = event as PointerEvent;
    clearSuppressedClick();
    if (!getZoomImage(pe)) return;
    pointerStart = { x: pe.clientX, y: pe.clientY };
  };

  const handlePointerUp = (event: Event) => {
    const pe = event as PointerEvent;
    if (!pointerStart) return;
    const moved =
      Math.abs(pe.clientX - pointerStart.x) > 8 ||
      Math.abs(pe.clientY - pointerStart.y) > 8;
    pointerStart = null;
    if (moved) {
      suppressNextClick('dragged');
      return;
    }
    if (openImage(pe)) {
      suppressNextClick('handled');
    }
  };

  const handlePointerCancel = () => {
    pointerStart = null;
  };

  const handleClick = (event: Event) => {
    const me = event as MouseEvent;
    if (me.detail !== 0 && suppressClickMode !== 'none') {
      const mode = suppressClickMode;
      clearSuppressedClick();
      if (mode === 'handled') {
        me.preventDefault();
        me.stopPropagation();
        me.stopImmediatePropagation();
      }
      return;
    }
    openImage(me);
  };

  const handleTouchStart = (event: Event) => {
    if (!getZoomImage(event)) return;
    event.stopPropagation();
  };

  root.addEventListener('pointerdown', handlePointerDown, true);
  root.addEventListener('pointerup', handlePointerUp, true);
  root.addEventListener('pointercancel', handlePointerCancel, true);
  root.addEventListener('click', handleClick, true);
  root.addEventListener('touchstart', handleTouchStart, true);

  return () => {
    clearSuppressedClick();
    root.removeEventListener('pointerdown', handlePointerDown, true);
    root.removeEventListener('pointerup', handlePointerUp, true);
    root.removeEventListener('pointercancel', handlePointerCancel, true);
    root.removeEventListener('click', handleClick, true);
    root.removeEventListener('touchstart', handleTouchStart, true);
  };
}
