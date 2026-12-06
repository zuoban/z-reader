import { clamp } from '@/lib/reader-page';

export function scrollReaderViewport(
  scrollElement: HTMLElement,
  direction: -1 | 1,
  lineHeight = 0,
): boolean {
  const height = scrollElement.clientHeight;
  if (height === 0) return false;

  // Keep the last lines in view, even with large type or a short viewport.
  const overlap = Math.min(Math.floor(height / 2), Math.max(64, Math.ceil(lineHeight * 2)));
  const maxScroll = Math.max(0, scrollElement.scrollHeight - height);
  const current = scrollElement.scrollTop;
  const target = clamp(current + direction * (height - overlap), 0, maxScroll);
  if ((target - current) * direction <= 0) return false;

  scrollElement.scrollTop = target;
  return scrollElement.scrollTop !== current;
}
