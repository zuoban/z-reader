import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';

export function useReaderImagePreview(pageRef: RefObject<HTMLDivElement | null>) {
  const [zoomedImage, setZoomedImage] = useState<{ src: string; alt: string } | null>(null);
  const previousFocus = useRef<HTMLElement | null>(null);

  const handleImageOpen = useCallback((image: { src: string; alt: string }) => {
    previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setZoomedImage(image);
  }, []);

  const handleImageClose = useCallback(() => {
    setZoomedImage(null);
    if (previousFocus.current?.isConnected) previousFocus.current.focus();
    previousFocus.current = null;
  }, []);

  useEffect(() => {
    const page = pageRef.current;
    if (!zoomedImage || !page) return;
    page.dataset.readerImageZoomOpen = 'true';
    return () => { delete page.dataset.readerImageZoomOpen; };
  }, [pageRef, zoomedImage]);

  return { zoomedImage, handleImageOpen, handleImageClose };
}
