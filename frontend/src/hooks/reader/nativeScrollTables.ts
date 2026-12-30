import { READER_TABLE_FONT_SCALE, READER_TABLE_MARGIN_EM } from '@/lib/reader-stylesheet';
import { getPretextBlockParent, pretextEnabled } from './pretextMetrics';

const TABLE_CONTAINER = 'zr-scroll-table';
const MIN_CHAPTER_BLOCKS = 128;
const MIN_TABLE_CELLS = 32;
const WRAPPER_MARGIN_EM = READER_TABLE_MARGIN_EM * READER_TABLE_FONT_SCALE;

function canWrapTables(
  chapter: HTMLElement,
  stylesheet: CSSStyleSheet | null,
  tables: HTMLTableElement[],
): boolean {
  for (const rule of stylesheet?.cssRules ?? []) {
    if (!(rule instanceof CSSStyleRule)) return false;
    for (const selector of rule.selectorText.split(',')) {
      const scoped = selector.trim().replace(/^:where\(\.zr-chapter-body\)/, '.zr-chapter-body');
      const simple = scoped.replace(/:{1,2}(?:first-letter|first-line)\b/g, '');
      const positions = /([\w.#-]+):(?:first|last)-child\b/g;
      for (const [, subject] of simple.matchAll(positions)) {
        if (tables.some(table => table.matches(subject))) return false;
      }
      if (!/^[\w.#\s-]+$/.test(simple.replace(positions, '$1')) ||
          /(?:^|\s)zr-scroll-table\b/i.test(simple)) return false;
      const float = rule.style.getPropertyValue('float');
      if (float && float !== 'none' &&
          (chapter.matches(selector.trim()) || chapter.querySelector(selector.trim()))) return false;
      if (rule.style.getPropertyValue('font-size') &&
          tables.some(table => table.matches(selector.trim()))) return false;
    }
  }
  return !Array.from(chapter.querySelectorAll<HTMLElement>('[style]')).some(element =>
    Boolean(element.style.cssFloat && element.style.cssFloat !== 'none'));
}

export function createNativeScrollTables(chapter: HTMLElement, bookStyle: HTMLStyleElement) {
  const supported = pretextEnabled(chapter.ownerDocument) &&
    typeof window.requestIdleCallback === 'function' &&
    window.CSS?.supports('content-visibility: auto') &&
    window.CSS.supports('contain-intrinsic-block-size: auto 1px');
  const wrappers = new Map<HTMLTableElement, HTMLElement>();
  let active = false;
  let frame: number | undefined;
  let idle: number | undefined;

  function cancel() {
    if (frame !== undefined) window.cancelAnimationFrame(frame);
    if (idle !== undefined) window.cancelIdleCallback(idle);
    frame = undefined;
    idle = undefined;
  }

  function disable() {
    cancel();
    if (!active) return;
    active = false;
    for (const [table, wrapper] of wrappers) {
      if (!wrapper.style.contentVisibility) continue;
      wrapper.style.display = 'contents';
      wrapper.style.removeProperty('margin-block');
      wrapper.style.removeProperty('content-visibility');
      wrapper.style.removeProperty('contain-intrinsic-block-size');
      table.removeAttribute('style');
    }
  }

  function enable() {
    if (!wrappers.size || active || frame !== undefined || idle !== undefined) return;
    frame = window.requestAnimationFrame(() => {
      frame = window.requestAnimationFrame(() => {
        frame = undefined;
        idle = window.requestIdleCallback(() => {
          idle = undefined;
          const parent = getPretextBlockParent(chapter);
          const parentStyle = window.getComputedStyle(parent);
          if (parentStyle.display !== 'block' || parentStyle.writingMode !== 'horizontal-tb') return;
          const margin = parseFloat(parentStyle.fontSize) * WRAPPER_MARGIN_EM;
          const measured = [];
          for (const [table, wrapper] of wrappers) {
            const style = window.getComputedStyle(table);
            if (style.display !== 'table' || style.position !== 'static' ||
                style.cssFloat !== 'none' || style.writingMode !== 'horizontal-tb' ||
                ![style.marginTop, style.marginBottom].every(
                  value => Math.abs(parseFloat(value) - margin) < 0.05,
                )) continue;
            const height = table.getBoundingClientRect().height;
            if (height > 0) measured.push({ table, wrapper, height });
          }
          active = measured.length > 0;
          for (const { table, wrapper, height } of measured) {
            table.style.setProperty('margin-block', '0px', 'important');
            wrapper.style.display = 'flow-root';
            wrapper.style.marginBlock = `${WRAPPER_MARGIN_EM}em`;
            wrapper.style.containIntrinsicBlockSize = `auto ${height}px`;
            wrapper.style.contentVisibility = 'auto';
          }
        });
      });
    });
  }

  return {
    get hasActiveTables() {
      return active;
    },
    mount(blockCount: number) {
      cancel();
      active = false;
      wrappers.clear();
      if (!supported || blockCount < MIN_CHAPTER_BLOCKS) return;
      const tables = Array.from(getPretextBlockParent(chapter).children).filter(
        (element): element is HTMLTableElement => element instanceof HTMLTableElement &&
          !element.caption && !element.hasAttribute('style') &&
          element.querySelectorAll('td, th').length >= MIN_TABLE_CELLS,
      );
      if (!tables.length || !canWrapTables(chapter, bookStyle.sheet, tables)) return;
      for (const table of tables) {
        const wrapper = chapter.ownerDocument.createElement(TABLE_CONTAINER);
        wrapper.style.display = 'contents';
        table.before(wrapper);
        wrapper.append(table);
        wrappers.set(table, wrapper);
      }
    },
    enable,
    disable,
    getActiveWrapper(element: Element): HTMLElement | null {
      if (!active) return null;
      const wrapper = element.closest<HTMLElement>(TABLE_CONTAINER);
      return wrapper?.style.contentVisibility ? wrapper : null;
    },
  };
}
