import {
  createPretextMetrics, getPretextBlockParent, isPretextBlock, pretextEnabled,
} from './pretextMetrics';

const MIN_PARAGRAPHS = 32;
const MIN_ELIGIBLE_SHARE = 0.25;
const REFRESH_DELAY_MS = 100;
const IDLE_SLICE_MS = 4;

export function createPretextScrollLayout(chapter: HTMLElement, minimum = MIN_PARAGRAPHS) {
  if (!pretextEnabled(chapter.ownerDocument) ||
      typeof window.requestIdleCallback !== 'function' ||
      !window.CSS?.supports('content-visibility: auto') ||
      !window.CSS.supports('contain-intrinsic-block-size: auto 1px')) {
    return null;
  }

  let paragraphs: HTMLElement[] | null = [];
  let metrics: ReturnType<typeof createPretextMetrics> | undefined;
  const enhanced = new Set<HTMLElement>();
  let pending: number | undefined;
  let frame: number | undefined;
  let timer: number | undefined;
  let generation = 0;
  let fontsChanged = false;

  function cancel() {
    generation += 1;
    if (pending !== undefined) window.cancelIdleCallback(pending);
    if (frame !== undefined) window.cancelAnimationFrame(frame);
    if (timer !== undefined) window.clearTimeout(timer);
    pending = undefined;
    frame = undefined;
    timer = undefined;
  }

  function restoreParagraph(paragraph: HTMLElement) {
    if (!enhanced.delete(paragraph)) return;
    paragraph.style.removeProperty('content-visibility');
    paragraph.style.removeProperty('contain-intrinsic-block-size');
    if (!paragraph.style.length) paragraph.removeAttribute('style');
  }

  function reset() {
    cancel();
    for (const paragraph of enhanced) restoreParagraph(paragraph);
    paragraphs = [];
    metrics = undefined;
    fontsChanged = false;
  }

  function refresh(invalidateFonts = false) {
    if (paragraphs?.length === 0) return;
    fontsChanged ||= invalidateFonts;
    cancel();
    const job = generation;

    frame = window.requestAnimationFrame(() => {
      if (job !== generation) return;
      frame = window.requestAnimationFrame(() => {
        frame = undefined;
        if (job !== generation) return;
        timer = window.setTimeout(() => {
          timer = undefined;
          if (job !== generation) return;
          scheduleIdle(() => void calculate().catch(fallback));
        }, REFRESH_DELAY_MS);
      });
    });

    function fallback() {
      if (job === generation) reset();
    }

    function scheduleIdle(callback: IdleRequestCallback) {
      pending = window.requestIdleCallback((deadline) => {
        pending = undefined;
        if (job === generation) callback(deadline);
      });
    }

    async function calculate() {
      if (paragraphs === null) {
        const candidates = Array.from(getPretextBlockParent(chapter).children).filter(isPretextBlock);
        const enoughText = candidates.length >= minimum && candidates.length >=
          chapter.querySelectorAll('[data-zr-block]:not(span)').length * MIN_ELIGIBLE_SHARE;
        paragraphs = enoughText ? candidates : [];
      }
      const candidates = paragraphs;
      if (!candidates.length) return;
      const hasAutoWrap = candidates.some((paragraph) => {
        const tw = window.getComputedStyle(paragraph).textWrapStyle;
        return !tw || tw === 'auto';
      });
      if (!hasAutoWrap) return;
      const [pretext, richInline] = await Promise.all([
        import('@chenglou/pretext'),
        candidates.some((paragraph) => paragraph.childElementCount)
          ? import('@chenglou/pretext/rich-inline') : undefined,
        chapter.ownerDocument.fonts?.ready,
      ]);
      if (job !== generation) return;
      metrics ??= createPretextMetrics(pretext, richInline);
      if (fontsChanged) {
        metrics.invalidate();
        fontsChanged = false;
      }

      const stack: Element[] = [];
      for (let i = chapter.children.length - 1; i >= 0; i -= 1) {
        stack.push(chapter.children[i]);
      }
      let next = 0;
      const measurements: Array<{ paragraph: HTMLElement; style: CSSStyleDeclaration; width: number }> = [];
      let estimates: number[] = [];

      function readSlice(deadline: IdleDeadline) {
        if (job !== generation) return;
        const end = window.performance.now() + IDLE_SLICE_MS;
        const hasTime = () => window.performance.now() < end && deadline.timeRemaining() > 2;
        try {
          while (stack.length) {
            const el = stack.pop()!;
            const tag = el.tagName;
            if (tag !== 'PRE' && tag !== 'CODE') {
              const children = el.children;
              for (let i = children.length - 1; i >= 0; i -= 1) {
                stack.push(children[i]);
              }
              if (!el.classList.contains('zr-code-card') &&
                  !el.classList.contains('zr-code-header') &&
                  window.getComputedStyle(el).cssFloat !== 'none') {
                paragraphs = [];
                for (const paragraph of enhanced) restoreParagraph(paragraph);
                return;
              }
            }
            if (!hasTime()) {
              scheduleIdle(readSlice);
              return;
            }
          }

          if (next < candidates.length) {
            do {
              const paragraph = candidates[next++];
              const style = window.getComputedStyle(paragraph);
              const width = paragraph.clientWidth -
                parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
              measurements.push({ paragraph, style, width });
            } while (next < candidates.length && hasTime());
            if (next < candidates.length || !hasTime()) {
              scheduleIdle(readSlice);
              return;
            }
          }

          if (estimates.length < measurements.length) {
            do {
              const item = measurements[estimates.length];
              estimates.push(metrics?.measure(item.paragraph, item.style, item.width) ?? 0);
            } while (estimates.length < measurements.length && hasTime());
          }

          if (estimates.length === measurements.length) {
            frame = window.requestAnimationFrame(commit);
          } else {
            scheduleIdle(readSlice);
          }
        } catch {
          fallback();
        }
      }

      function commit() {
        frame = undefined;
        if (job !== generation) return;
        for (const [index, height] of estimates.entries()) {
          const paragraph = measurements[index].paragraph;
          if (height <= 0) {
            restoreParagraph(paragraph);
            continue;
          }
          const intrinsicSize = `auto ${height}px`;
          if (!enhanced.has(paragraph)) paragraph.style.contentVisibility = 'auto';
          if (paragraph.style.containIntrinsicBlockSize !== intrinsicSize) {
            paragraph.style.containIntrinsicBlockSize = intrinsicSize;
          }
          enhanced.add(paragraph);
        }
        estimates = [];
        measurements.length = 0;
      }

      scheduleIdle(readSlice);
    }
  }

  return {
    attach() {
      reset();
      paragraphs = null;
      refresh();
    },
    refresh,
    reset,
  };
}
