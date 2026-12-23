import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react';
import {
  getNextImageZoomScale,
  getZoomedState,
  type ReaderImageZoomState,
} from '@/lib/reader-page';

export function useReaderImageZoom(pageRef: RefObject<HTMLDivElement | null>) {
  const [zoomedImage, setZoomedImage] = useState<{ src: string; alt: string } | null>(
    null
  );
  const [imageZoom, setImageZoom] = useState<ReaderImageZoomState>({
    scale: 1,
    x: 0,
    y: 0,
  });
  const [imageInteracting, setImageInteracting] = useState(false);

  const imageZoomSurfaceRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const suppressBackdropCloseRef = useRef(false);
  const suppressBackdropTimerRef = useRef<number | null>(null);
  const imageMoveFrameRef = useRef<number | null>(null);
  const pendingImageZoomRef = useRef<ReaderImageZoomState | null>(null);
  const imagePointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const imageDragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
  } | null>(null);
  const imageGestureRef = useRef<{
    distance: number;
    scale: number;
    centerX: number;
    centerY: number;
    x: number;
    y: number;
  } | null>(null);
  const imageLastTapRef = useRef<{
    time: number;
    x: number;
    y: number;
  } | null>(null);

  const handleImageOpen = useCallback((image: { src: string; alt: string }) => {
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    suppressBackdropCloseRef.current = false;
    setImageZoom({ scale: 1, x: 0, y: 0 });
    setImageInteracting(false);
    setZoomedImage(image);
  }, []);

  const handleImageClose = useCallback(() => {
    setZoomedImage(null);
    setImageZoom({ scale: 1, x: 0, y: 0 });
    setImageInteracting(false);
    suppressBackdropCloseRef.current = false;
    imagePointersRef.current.clear();
    imageDragRef.current = null;
    imageGestureRef.current = null;
    imageLastTapRef.current = null;

    const previousFocus = previousFocusRef.current;
    previousFocusRef.current = null;
    if (previousFocus && previousFocus.isConnected) {
      previousFocus.focus();
    }
  }, []);

  const handleImageZoomReset = useCallback(() => {
    setImageZoom({ scale: 1, x: 0, y: 0 });
  }, []);

  const stepImageZoom = useCallback((direction: -1 | 1) => {
    const centerX = window.innerWidth / 2;
    const centerY = window.innerHeight / 2;
    setImageZoom((state) => {
      const nextScale = getNextImageZoomScale(state.scale, direction);
      return getZoomedState(state, nextScale, centerX, centerY);
    });
  }, []);

  const handleImageZoomIn = useCallback(() => {
    stepImageZoom(1);
  }, [stepImageZoom]);

  const handleImageZoomOut = useCallback(() => {
    stepImageZoom(-1);
  }, [stepImageZoom]);

  const toggleImageZoom = useCallback((clientX: number, clientY: number) => {
    setImageZoom((state) => {
      if (state.scale > 1.05) {
        return { scale: 1, x: 0, y: 0 };
      }
      return getZoomedState(state, 2.5, clientX, clientY);
    });
  }, []);

  const clearSuppressBackdrop = useCallback(() => {
    suppressBackdropCloseRef.current = false;
    if (suppressBackdropTimerRef.current !== null) {
      window.clearTimeout(suppressBackdropTimerRef.current);
      suppressBackdropTimerRef.current = null;
    }
  }, []);

  const markSuppressBackdrop = useCallback(() => {
    suppressBackdropCloseRef.current = true;
    if (suppressBackdropTimerRef.current !== null) {
      window.clearTimeout(suppressBackdropTimerRef.current);
    }
    suppressBackdropTimerRef.current = window.setTimeout(() => {
      suppressBackdropCloseRef.current = false;
      suppressBackdropTimerRef.current = null;
    }, 300);
  }, []);

  useEffect(() => () => {
    if (suppressBackdropTimerRef.current !== null) {
      window.clearTimeout(suppressBackdropTimerRef.current);
      suppressBackdropTimerRef.current = null;
    }
  }, []);

  const handleImageSurfaceClick = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      event.stopPropagation();
      if (suppressBackdropCloseRef.current) {
        clearSuppressBackdrop();
        return;
      }
      if (event.target === event.currentTarget) {
        handleImageClose();
      }
    },
    [clearSuppressBackdrop, handleImageClose]
  );

  const handleImageDoubleClick = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      event.preventDefault();
      event.stopPropagation();
      clearSuppressBackdrop();
      toggleImageZoom(event.clientX, event.clientY);
    },
    [clearSuppressBackdrop, toggleImageZoom]
  );

  const handleImagePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      event.stopPropagation();
      if (typeof event.currentTarget.setPointerCapture === 'function') {
        event.currentTarget.setPointerCapture(event.pointerId);
      }
      setImageInteracting(true);
      imagePointersRef.current.set(event.pointerId, {
        x: event.clientX,
        y: event.clientY,
      });

      const pointers = Array.from(imagePointersRef.current.values());
      if (pointers.length === 2) {
        const [first, second] = pointers;
        imageGestureRef.current = {
          distance: Math.hypot(second.x - first.x, second.y - first.y),
          scale: imageZoom.scale,
          centerX: (first.x + second.x) / 2,
          centerY: (first.y + second.y) / 2,
          x: imageZoom.x,
          y: imageZoom.y,
        };
        imageDragRef.current = null;
        return;
      }

      clearSuppressBackdrop();
      if (imageZoom.scale > 1) {
        imageDragRef.current = {
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          originX: imageZoom.x,
          originY: imageZoom.y,
        };
      }
    },
    [clearSuppressBackdrop, imageZoom]
  );

  const handleImagePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!imagePointersRef.current.has(event.pointerId)) return;

      event.preventDefault();
      event.stopPropagation();
      imagePointersRef.current.set(event.pointerId, {
        x: event.clientX,
        y: event.clientY,
      });

      const scheduleZoomUpdate = (next: ReaderImageZoomState) => {
        pendingImageZoomRef.current = next;
        if (imageMoveFrameRef.current !== null) return;
        imageMoveFrameRef.current = window.requestAnimationFrame(() => {
          imageMoveFrameRef.current = null;
          const pending = pendingImageZoomRef.current;
          pendingImageZoomRef.current = null;
          if (pending) setImageZoom(pending);
        });
      };

      const pointers = Array.from(imagePointersRef.current.values());
      const gesture = imageGestureRef.current;
      if (pointers.length >= 2 && gesture) {
        const [first, second] = pointers;
        const centerX = (first.x + second.x) / 2;
        const centerY = (first.y + second.y) / 2;
        const distance = Math.hypot(second.x - first.x, second.y - first.y);
        const baseState = {
          scale: gesture.scale,
          x: gesture.x,
          y: gesture.y,
        };
        const nextState = getZoomedState(
          baseState,
          gesture.scale * (distance / Math.max(gesture.distance, 1)),
          gesture.centerX,
          gesture.centerY
        );

        scheduleZoomUpdate({
          ...nextState,
          x: nextState.x + centerX - gesture.centerX,
          y: nextState.y + centerY - gesture.centerY,
        });
        return;
      }

      const drag = imageDragRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;

      scheduleZoomUpdate({
        scale: pendingImageZoomRef.current?.scale ?? imageZoom.scale,
        x: drag.originX + event.clientX - drag.startX,
        y: drag.originY + event.clientY - drag.startY,
      });
    },
    [imageZoom.scale]
  );

  useEffect(() => () => {
    if (imageMoveFrameRef.current !== null) {
      window.cancelAnimationFrame(imageMoveFrameRef.current);
      imageMoveFrameRef.current = null;
    }
  }, []);

  const handleImagePointerEnd = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      event.stopPropagation();
      if (imageMoveFrameRef.current !== null) {
        window.cancelAnimationFrame(imageMoveFrameRef.current);
        imageMoveFrameRef.current = null;
      }
      let effectiveZoom = imageZoom;
      if (pendingImageZoomRef.current) {
        effectiveZoom = pendingImageZoomRef.current;
        pendingImageZoomRef.current = null;
        setImageZoom(effectiveZoom);
      }
      const drag = imageDragRef.current;
      const moved = drag
        ? Math.abs(event.clientX - drag.startX) > 8 ||
          Math.abs(event.clientY - drag.startY) > 8
        : false;
      const wasGesture = Boolean(imageGestureRef.current);

      if (
        typeof event.currentTarget.hasPointerCapture === 'function' &&
        event.currentTarget.hasPointerCapture(event.pointerId)
      ) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }

      imagePointersRef.current.delete(event.pointerId);
      setImageInteracting(imagePointersRef.current.size > 0);
      imageGestureRef.current = null;
      imageDragRef.current = null;

      if (moved || wasGesture) {
        markSuppressBackdrop();
      }

      const remaining = Array.from(imagePointersRef.current.entries());
      if (remaining.length === 1 && effectiveZoom.scale > 1) {
        const [pointerId, pointer] = remaining[0];
        imageDragRef.current = {
          pointerId,
          startX: pointer.x,
          startY: pointer.y,
          originX: effectiveZoom.x,
          originY: effectiveZoom.y,
        };
      }

      if (
        event.pointerType === 'mouse' ||
        moved ||
        wasGesture ||
        imagePointersRef.current.size > 0
      ) {
        return;
      }

      const now = window.performance.now();
      const lastTap = imageLastTapRef.current;
      const isDoubleTap =
        lastTap &&
        now - lastTap.time < 320 &&
        Math.hypot(event.clientX - lastTap.x, event.clientY - lastTap.y) < 32;

      if (isDoubleTap) {
        imageLastTapRef.current = null;
        markSuppressBackdrop();
        toggleImageZoom(event.clientX, event.clientY);
        return;
      }

      imageLastTapRef.current = {
        time: now,
        x: event.clientX,
        y: event.clientY,
      };
    },
    [imageZoom, markSuppressBackdrop, toggleImageZoom]
  );

  useEffect(() => {
    if (!pageRef.current) return;
    if (zoomedImage) {
      pageRef.current.dataset.readerImageZoomOpen = 'true';
    } else {
      delete pageRef.current.dataset.readerImageZoomOpen;
    }
  }, [pageRef, zoomedImage]);

  useEffect(() => {
    if (!zoomedImage) return;

    function handleKeyDown(event: KeyboardEvent) {
      if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey) {
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        handleImageClose();
        return;
      }
      if (event.key === '+' || event.key === '=') {
        event.preventDefault();
        event.stopPropagation();
        handleImageZoomIn();
        return;
      }
      if (event.key === '-' || event.key === '_') {
        event.preventDefault();
        event.stopPropagation();
        handleImageZoomOut();
        return;
      }
      if (event.key === '0') {
        event.preventDefault();
        event.stopPropagation();
        handleImageZoomReset();
      }
    }

    window.addEventListener('keydown', handleKeyDown, { capture: true });
    return () => {
      window.removeEventListener('keydown', handleKeyDown, { capture: true });
    };
  }, [
    handleImageClose,
    handleImageZoomIn,
    handleImageZoomOut,
    handleImageZoomReset,
    zoomedImage,
  ]);

  useEffect(() => {
    const surface = imageZoomSurfaceRef.current;
    if (!zoomedImage || !surface) return;

    function handleWheel(event: WheelEvent) {
      event.preventDefault();
      event.stopPropagation();
      setImageZoom((state) => {
        const nextScale = state.scale * Math.exp(-event.deltaY * 0.0015);
        return getZoomedState(state, nextScale, event.clientX, event.clientY);
      });
    }

    surface.addEventListener('wheel', handleWheel, { passive: false });
    return () => {
      surface.removeEventListener('wheel', handleWheel);
    };
  }, [zoomedImage]);

  const handleImageWheelZoom = useCallback((deltaY: number, clientX: number, clientY: number) => {
    setImageZoom((state) => {
      const nextScale = state.scale * Math.exp(-deltaY * 0.0015);
      return getZoomedState(state, nextScale, clientX, clientY);
    });
  }, []);

  return {
    zoomedImage,
    imageZoom,
    imageInteracting,
    imageZoomSurfaceRef,
    handleImageOpen,
    handleImageClose,
    handleImageZoomIn,
    handleImageZoomOut,
    handleImageZoomReset,
    handleImageSurfaceClick,
    toggleImageZoom,
    handleImageDoubleClick,
    handleImagePointerDown,
    handleImagePointerMove,
    handleImagePointerEnd,
    handleImageWheelZoom,
  };
}
