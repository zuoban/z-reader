import {
  createPretextMetrics, getPretextBlockParent, isPretextBlock, pretextEnabled,
} from './pretextMetrics';

const BREAK_ATTRIBUTE = 'data-zr-pretext-break';
const ACTIVE_ATTRIBUTE = 'data-zr-pretext-pages';
const BLOCKS_PER_BATCH = 12;

export function createPretextPagination(
  chapter: HTMLElement,
  commit: (apply: () => void, pages: number) => void,
) {
  if (!pretextEnabled(chapter.ownerDocument) ||
      typeof window.requestIdleCallback !== 'function') return null;

  let generation = 0;
  let pending: number | undefined;
  let blocks: HTMLElement[] = [];
  let heading: HTMLElement | null = null;
  let markedBreaks = new Set<HTMLElement>();
  let metrics: ReturnType<typeof createPretextMetrics> | undefined;
  let fontsChanged = false;

  function clear() {
    generation += 1;
    if (pending !== undefined) window.cancelIdleCallback(pending);
    pending = undefined;
    if (chapter.hasAttribute(ACTIVE_ATTRIBUTE)) chapter.removeAttribute(ACTIVE_ATTRIBUTE);
  }

  function reset() {
    clear();
    for (const block of markedBreaks) block.removeAttribute(BREAK_ATTRIBUTE);
    markedBreaks.clear();
    blocks = [];
    heading = null;
    metrics = undefined;
  }

  function attach() {
    reset();
    const parent = getPretextBlockParent(chapter);
    const candidates = Array.from(parent.children);
    while (candidates.at(-1)?.matches('p:empty')) candidates.pop();
    const first = candidates[0];
    if (first instanceof HTMLElement && first.matches('h1,h2,h3,h4,h5,h6')) {
      heading = first;
      candidates.shift();
    }
    if (candidates.length && candidates.every(isPretextBlock)) blocks = candidates;
  }

  function refresh(pageHeight: number, invalidateFonts = false) {
    fontsChanged ||= invalidateFonts;
    if (!blocks.length) return;
    if (pending !== undefined) {
      window.cancelIdleCallback(pending);
      pending = undefined;
    }
    const job = ++generation;

    pending = window.requestIdleCallback(() => {
      pending = undefined;
      void calculate().catch(() => {
        if (job === generation) clear();
      });
    });

    async function calculate() {
      const hasNonAutoWrap = blocks.some((block) => {
        const tw = window.getComputedStyle(block).textWrapStyle;
        return Boolean(tw && tw !== 'auto');
      });
      if (hasNonAutoWrap) return;
      const [pretext, richInline] = await Promise.all([
        import('@chenglou/pretext'),
        blocks.some((block) => block.childElementCount)
          ? import('@chenglou/pretext/rich-inline') : undefined,
        chapter.ownerDocument.fonts?.ready,
      ]);
      if (job !== generation) return;
      metrics ??= createPretextMetrics(pretext, richInline);
      if (fontsChanged) {
        metrics.invalidate();
        fontsChanged = false;
      }

      const breaks: HTMLElement[] = [];
      let next = 0;
      let used = 0;
      let trailingMargin = 0;
      function batch(deadline: IdleDeadline) {
        pending = undefined;
        try {
          if (next === 0) {
            const parent = getPretextBlockParent(chapter);
            const style = window.getComputedStyle(parent);
            if (style.direction !== 'ltr' || style.writingMode !== 'horizontal-tb' ||
                Array.from(parent.childNodes).some(
                  (node) => node.nodeType === Node.TEXT_NODE && node.textContent?.trim(),
                )) return;
            if (heading) {
              const style = window.getComputedStyle(heading);
              used = heading.getBoundingClientRect().height + parseFloat(style.marginTop);
              trailingMargin = parseFloat(style.marginBottom);
            }
          }

          let processed = 0;
          do {
            const block = blocks[next++];
            const style = window.getComputedStyle(block);
            if (style.breakBefore !== 'auto' || style.breakAfter !== 'auto') return;
            const width = block.clientWidth -
              parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
            const contentHeight = metrics?.measure(block, style, width) ?? 0;
            if (!contentHeight) return;
            const height = contentHeight + parseFloat(style.paddingTop) +
              parseFloat(style.paddingBottom) + parseFloat(style.borderTopWidth) +
              parseFloat(style.borderBottomWidth);
            const marginTop = parseFloat(style.marginTop);
            const marginBottom = parseFloat(style.marginBottom);
            if (!(marginTop >= 0 && marginBottom >= 0 && height + marginTop <= pageHeight)) return;

            const end = used + Math.max(trailingMargin, marginTop) + height;
            if (end > pageHeight && next > 1) {
              breaks.push(block);
              used = height + marginTop;
            } else {
              used = end;
            }
            trailingMargin = marginBottom;
          } while (++processed < BLOCKS_PER_BATCH && next < blocks.length &&
                   deadline.timeRemaining() > 2);

          if (next < blocks.length) {
            pending = window.requestIdleCallback(batch);
          } else if (breaks.length) {
            commit(() => {
              const nextBreaks = new Set(breaks);
              for (const block of markedBreaks) {
                if (!nextBreaks.has(block)) block.removeAttribute(BREAK_ATTRIBUTE);
              }
              for (const block of nextBreaks) {
                if (!markedBreaks.has(block)) block.setAttribute(BREAK_ATTRIBUTE, '');
              }
              markedBreaks = nextBreaks;
              chapter.setAttribute(ACTIVE_ATTRIBUTE, '');
            }, breaks.length + 1);
          }
        } catch {
          clear();
        }
      }
      pending = window.requestIdleCallback(batch);
    }
  }

  return { attach, clear, refresh, reset };
}
