import type { PreparedText } from '@chenglou/pretext';
import type { PreparedRichInline, RichInlineItem } from '@chenglou/pretext/rich-inline';

type Pretext = typeof import('@chenglou/pretext');
type RichInline = typeof import('@chenglou/pretext/rich-inline');

export function pretextEnabled(doc: Document): boolean {
  return new URLSearchParams(doc.location?.search).get('layout') !== 'native';
}

export function getPretextBlockParent(chapter: HTMLElement): Element {
  const wrapper = chapter.childElementCount === 1 ? chapter.firstElementChild : null;
  return wrapper?.matches('div:not([class], [style], [dir], [lang])') ? wrapper : chapter;
}

export function isPretextBlock(element: Element): element is HTMLElement {
  return element.matches('p[data-zr-block]:not([style], [dir], [lang])') &&
    Boolean(element.textContent?.trim()) &&
    (!element.childElementCount ||
      !element.querySelector(':not(a, b, em, i, s, span, strong, u), [dir], [lang]'));
}

function fontFor(style: CSSStyleDeclaration): string {
  return `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
}

function collectInlineItems(
  block: HTMLElement,
  base: CSSStyleDeclaration,
  wordBreak: 'normal' | 'keep-all',
): RichInlineItem[] | null {
  const items: RichInlineItem[] = [];

  function collect(parent: Element, style: CSSStyleDeclaration): boolean {
    const font = fontFor(style);
    const letterSpacing = parseFloat(style.letterSpacing) || 0;
    for (const node of parent.childNodes) {
      if (node.nodeType === Node.TEXT_NODE && node.textContent) {
        items.push({ text: node.textContent, font, letterSpacing });
      } else if (node instanceof Element) {
        const inline = window.getComputedStyle(node);
        if (inline.display !== 'inline' || inline.position !== 'static' ||
            inline.cssFloat !== 'none' || inline.verticalAlign !== 'baseline' ||
            inline.whiteSpace !== base.whiteSpace || inline.textTransform !== 'none' ||
            inline.direction !== base.direction || inline.fontSize !== base.fontSize ||
            inline.fontFamily !== base.fontFamily || inline.lineHeight !== base.lineHeight ||
            (inline.wordBreak === 'keep-all' ? 'keep-all' : 'normal') !== wordBreak ||
            [inline.paddingLeft, inline.paddingRight, inline.marginLeft, inline.marginRight,
              inline.borderLeftWidth, inline.borderRightWidth].some((value) => parseFloat(value)) ||
            !collect(node, inline)) return false;
      }
    }
    return true;
  }

  return collect(block, base) ? items : null;
}

function hashText(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

export function createPretextMetrics(pretext: Pretext, richInline?: RichInline) {
  type Entry = {
    key: string;
    text: PreparedText | PreparedRichInline;
  };
  let prepared = new WeakMap<HTMLElement, Entry[]>();

  function getPrepared(block: HTMLElement, key: string, prepare: () => Entry['text']) {
    let entries = prepared.get(block);
    if (!entries) {
      entries = [];
      prepared.set(block, entries);
    }
    const index = entries.findIndex(entry => entry.key === key);
    const entry = index < 0 ? { key, text: prepare() } : entries.splice(index, 1)[0];
    if (entries.length === 2) entries.shift();
    entries.push(entry);
    return entry.text;
  }

  return {
    invalidate() {
      pretext.clearCache();
      prepared = new WeakMap();
    },
    measure(block: HTMLElement, style: CSSStyleDeclaration, width: number): number {
      const lineHeight = parseFloat(style.lineHeight);
      if (!(width > 0 && lineHeight > 0) || style.display !== 'block' ||
          style.cssFloat !== 'none' || style.position !== 'static' ||
          style.writingMode !== 'horizontal-tb' || style.whiteSpace !== 'normal' ||
          style.textTransform !== 'none' ||
          (style.textWrapStyle && style.textWrapStyle !== 'auto')) return 0;

      const indent = parseFloat(style.textIndent) || 0;
      const firstWidth = Math.max(1, width - indent);
      const wordBreak = style.wordBreak === 'keep-all' ? 'keep-all' : 'normal';
      const options = { wordBreak } as const;
      if (block.childElementCount && richInline) {
        const items = collectInlineItems(block, style, wordBreak);
        if (!items) return 0;
        let key = wordBreak;
        for (let i = 0; i < items.length; i += 1) {
          const item = items[i];
          key += `\0${item.font}\x1f${item.letterSpacing}\x1f${item.text.length}\x1f${hashText(item.text)}`;
        }
        const text = getPrepared(
          block, key, () => richInline.prepareRichInline(items, options),
        ) as PreparedRichInline;
        if (!indent) return richInline.measureRichInlineStats(text, width).lineCount * lineHeight;
        let lines = 0;
        let line = richInline.layoutNextRichInlineLineRange(text, firstWidth);
        while (line) {
          lines += 1;
          line = richInline.layoutNextRichInlineLineRange(text, width, line.end);
        }
        return lines * lineHeight;
      }
      if (block.childElementCount) return 0;

      const font = fontFor(style);
      const letterSpacing = parseFloat(style.letterSpacing) || 0;
      const key = `${font}\0${letterSpacing}\0${wordBreak}`;
      const text = getPrepared(block, key, () => pretext.prepare(
        block.textContent ?? '', font, { ...options, letterSpacing },
      )) as PreparedText;
      if (!indent) return pretext.layout(text, width, lineHeight).height;

      let lines = 0;
      let line = pretext.layoutNextLineRange(text, firstWidth);
      while (line) {
        lines += 1;
        line = pretext.layoutNextLineRange(text, width, line.end);
      }
      return lines * lineHeight;
    },
  };
}
