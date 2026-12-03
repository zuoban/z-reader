import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createNativeScrollTables } from '../nativeScrollTables';

describe('native scroll tables', () => {
  let chapter: HTMLElement;
  let bookStyle: HTMLStyleElement;
  let table: HTMLTableElement;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('CSS', { supports: () => true });
    vi.stubGlobal('requestIdleCallback', (callback: IdleRequestCallback) =>
      window.setTimeout(() => callback({ didTimeout: false, timeRemaining: () => 10 }), 0));
    vi.stubGlobal('cancelIdleCallback', window.clearTimeout.bind(window));
    chapter = document.createElement('article');
    chapter.className = 'zr-chapter-body';
    bookStyle = document.createElement('style');
    bookStyle.textContent = '.zr-chapter-body table { display: table; }';
    table = chapter.appendChild(document.createElement('table'));
    const row = table.insertRow();
    for (let index = 0; index < 32; index++) row.insertCell().textContent = `Cell ${index}`;
    document.body.append(chapter, bookStyle);
    vi.spyOn(window, 'getComputedStyle').mockImplementation(element => ({
      display: element === table ? 'table' : 'block',
      position: 'static',
      cssFloat: 'none',
      writingMode: 'horizontal-tb',
      fontSize: '20px',
      marginTop: '20.9px',
      marginBottom: '20.9px',
    }) as CSSStyleDeclaration);
    vi.spyOn(table, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 500, 300));
  });

  afterEach(() => {
    chapter.remove();
    bookStyle.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('reserves the native height after paint and preserves ranges across flow changes', () => {
    const layout = createNativeScrollTables(chapter, bookStyle);
    layout.mount(200);
    const wrapper = table.parentElement!;
    const text = table.rows[0].cells[0].firstChild!;
    const range = document.createRange();
    range.setStart(text, 2);
    range.collapse(true);
    layout.enable();
    expect(wrapper.style.display).toBe('contents');
    expect(layout.getActiveWrapper(table)).toBeNull();
    vi.runAllTimers();

    expect(layout.getActiveWrapper(table)).toBe(wrapper);
    expect(wrapper.style.containIntrinsicBlockSize).toBe('auto 300px');
    layout.disable();
    expect(wrapper.style.display).toBe('contents');
    expect(layout.getActiveWrapper(table)).toBeNull();
    expect(range.startContainer).toBe(text);
    expect(range.startOffset).toBe(2);
  });

  it.each([
    '.zr-chapter-body > table { width: 100%; }',
    '.zr-chapter-body table:first-child { width: 100%; }',
    '.zr-chapter-body :first-child { color: red; }',
  ])('keeps the original markup for structure-dependent book styles', (css) => {
    bookStyle.textContent = css;
    const layout = createNativeScrollTables(chapter, bookStyle);
    layout.mount(200);
    layout.enable();
    vi.runAllTimers();
    expect(table.parentElement).toBe(chapter);
  });

  it('cancels the idle measurement on section changes', () => {
    const layout = createNativeScrollTables(chapter, bookStyle);
    layout.mount(200);
    layout.enable();
    chapter.replaceChildren();
    layout.mount(0);
    vi.runAllTimers();
    expect(table.getBoundingClientRect).not.toHaveBeenCalled();
  });
});
