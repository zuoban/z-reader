import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPretextScrollLayout } from '../pretextScrollLayout';

const { prepare, layout, prepareRichInline, measureRichInlineStats } = vi.hoisted(() => ({
  prepare: vi.fn(() => ({})),
  layout: vi.fn(() => ({ height: 48, lineCount: 2 })),
  prepareRichInline: vi.fn(() => ({})),
  measureRichInlineStats: vi.fn(() => ({ lineCount: 3 })),
}));
vi.mock('@chenglou/pretext', () => ({ prepare, layout, clearCache: vi.fn() }));
vi.mock('@chenglou/pretext/rich-inline', () => ({ prepareRichInline, measureRichInlineStats }));

describe('Pretext scroll layout', () => {
  const idleCallbacks = new Map<number, IdleRequestCallback>();
  const originalURL = window.location.href;
  let chapter: HTMLElement;
  let nextCallback: number;
  let floatElement: Element | null;
  let fontSize: string;

  function runIdleSlice() {
    const [id, callback] = idleCallbacks.entries().next().value!;
    idleCallbacks.delete(id);
    callback({ didTimeout: false, timeRemaining: () => 10 });
  }

  async function startIdleLayout() {
    vi.advanceTimersByTime(150);
    runIdleSlice();
    await vi.dynamicImportSettled();
  }

  function finishLayout() {
    while (idleCallbacks.size) runIdleSlice();
    vi.advanceTimersToNextFrame();
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    nextCallback = 0;
    floatElement = null;
    fontSize = '17px';
    vi.stubGlobal('CSS', { supports: () => true });
    vi.stubGlobal('requestIdleCallback', (callback: IdleRequestCallback) => {
      idleCallbacks.set(++nextCallback, callback);
      return nextCallback;
    });
    vi.stubGlobal('cancelIdleCallback', (id: number) => idleCallbacks.delete(id));
    window.history.replaceState(null, '', '/');
    chapter = document.createElement('article');
    chapter.innerHTML = Array.from({ length: 32 }, (_, index) =>
      `<p data-zr-block="${index}">段落 ${index}</p>`).join('');
    document.body.append(chapter);
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(400);
    vi.spyOn(window, 'getComputedStyle').mockImplementation((element) => ({
      display: element.matches('a, strong') ? 'inline' : 'block',
      cssFloat: element === floatElement ? 'left' : 'none',
      position: 'static',
      verticalAlign: 'baseline',
      direction: 'ltr',
      writingMode: 'horizontal-tb',
      whiteSpace: 'normal',
      textTransform: 'none',
      paddingLeft: '0px',
      paddingRight: '0px',
      lineHeight: '24px',
      fontStyle: 'normal',
      fontWeight: element.matches('strong') ? '700' : '400',
      fontSize,
      fontFamily: 'serif',
      letterSpacing: 'normal',
      textIndent: '0px',
    }) as CSSStyleDeclaration);
  });

  afterEach(() => {
    chapter.remove();
    idleCallbacks.clear();
    window.history.replaceState(null, '', originalURL);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('uses the measured height and cancels pending work when deactivated', async () => {
    chapter.insertAdjacentHTML('beforeend', '<p data-zr-block="32"> </p>');
    const scrollLayout = createPretextScrollLayout(chapter)!;
    scrollLayout.attach();
    vi.advanceTimersToNextFrame();
    expect(idleCallbacks.size).toBe(0);
    await startIdleLayout();

    const first = chapter.querySelector('p')!;
    while (idleCallbacks.size) runIdleSlice();
    expect(first.getAttribute('style')).toBeNull();
    vi.advanceTimersToNextFrame();

    expect(prepare).toHaveBeenCalledWith('段落 0', 'normal 400 17px serif', {
      letterSpacing: 0, wordBreak: 'normal',
    });
    expect(layout).toHaveBeenCalledWith({}, 400, 24);
    expect(first.style.containIntrinsicBlockSize).toBe('auto 48px');

    scrollLayout.refresh();
    scrollLayout.reset();
    vi.advanceTimersByTime(150);
    expect(first.getAttribute('style')).toBeNull();
    expect(idleCallbacks.size).toBe(0);
  });

  it('only publishes the latest estimates and reuses preparation when the font size returns', async () => {
    const scrollLayout = createPretextScrollLayout(chapter)!;
    scrollLayout.attach();
    await startIdleLayout();
    finishLayout();
    expect(prepare).toHaveBeenCalledTimes(32);

    fontSize = '18px';
    scrollLayout.refresh();
    await startIdleLayout();
    finishLayout();
    expect(prepare).toHaveBeenCalledTimes(64);

    fontSize = '19px';
    scrollLayout.refresh();
    fontSize = '17px';
    scrollLayout.refresh();
    await startIdleLayout();
    finishLayout();
    expect(prepare).toHaveBeenCalledTimes(64);

    scrollLayout.refresh(true);
    await startIdleLayout();
    finishLayout();
    expect(prepare).toHaveBeenCalledTimes(96);
  });

  it('estimates simple inline text and preserves complex blocks in a mixed chapter', async () => {
    chapter.firstElementChild!.className = 'body-text';
    const nativeContent = `
      <p data-zr-block="32"><img src="photo.jpg" alt="Photo"></p>
      <p data-zr-block="33">Text with a <a href="#note"><strong>note</strong></a></p>
      <table><tbody><tr><td><p data-zr-block="34">Cell</p></td></tr></tbody></table>
      <p data-zr-block="35" style="text-align: right">Styled text</p>
      <p data-zr-block="36"> </p>
    `;
    chapter.insertAdjacentHTML('beforeend', nativeContent);
    const inline = chapter.querySelector<HTMLElement>('[data-zr-block="33"]')!;
    const nativeBlocks = Array.from(chapter.querySelectorAll('p')).slice(32)
      .filter((block) => block !== inline);
    const originalHTML = nativeBlocks.map((element) => element.outerHTML);
    const scrollLayout = createPretextScrollLayout(chapter)!;
    scrollLayout.attach();
    await startIdleLayout();
    finishLayout();

    expect(chapter.querySelectorAll('p[style*="contain-intrinsic-block-size"]')).toHaveLength(33);
    expect(inline.style.containIntrinsicBlockSize).toBe('auto 72px');
    expect(inline.querySelector('a')?.getAttribute('href')).toBe('#note');
    expect(prepareRichInline).toHaveBeenCalledWith([
      { text: 'Text with a ', font: 'normal 400 17px serif', letterSpacing: 0 },
      { text: 'note', font: 'normal 700 17px serif', letterSpacing: 0 },
    ], { wordBreak: 'normal' });
    expect(nativeBlocks.map((element) => element.outerHTML)).toEqual(originalHTML);

    floatElement = chapter.querySelector('img');
    scrollLayout.refresh();
    await startIdleLayout();
    finishLayout();
    expect(chapter.querySelectorAll('p[style*="contain-intrinsic-block-size"]')).toHaveLength(0);
    expect(nativeBlocks.map((element) => element.outerHTML)).toEqual(originalHTML);
  });

  it('requires enough eligible paragraphs and honors the native override', async () => {
    chapter.lastElementChild!.innerHTML = '<ruby>漢<rt>かん</rt></ruby>';
    createPretextScrollLayout(chapter)?.attach();
    await startIdleLayout();
    expect(idleCallbacks.size).toBe(0);
    window.history.replaceState(null, '', '?layout=native');
    expect(createPretextScrollLayout(chapter)).toBeNull();
  });

  it('uses native layout when eligible text is sparse in a complex chapter', async () => {
    chapter.insertAdjacentHTML('beforeend', Array.from({ length: 100 }, (_, index) =>
      `<figure data-zr-block="${index + 32}"><img alt=""></figure>`).join(''));

    createPretextScrollLayout(chapter)?.attach();
    await startIdleLayout();

    expect(idleCallbacks.size).toBe(0);
    expect(chapter.querySelector('p')?.getAttribute('style')).toBeNull();
  });

  it('skips loading Pretext when all eligible paragraphs use non-auto text-wrap', async () => {
    vi.spyOn(window, 'getComputedStyle').mockImplementation((element) => ({
      display: element.matches('a, strong') ? 'inline' : 'block',
      cssFloat: 'none',
      position: 'static',
      verticalAlign: 'baseline',
      direction: 'ltr',
      writingMode: 'horizontal-tb',
      whiteSpace: 'normal',
      textTransform: 'none',
      textWrapStyle: 'pretty',
      paddingLeft: '0px',
      paddingRight: '0px',
      lineHeight: '24px',
      fontStyle: 'normal',
      fontWeight: '400',
      fontSize,
      fontFamily: 'serif',
      letterSpacing: 'normal',
      textIndent: '0px',
    }) as CSSStyleDeclaration);

    createPretextScrollLayout(chapter)?.attach();
    await startIdleLayout();

    expect(prepare).not.toHaveBeenCalled();
    expect(prepareRichInline).not.toHaveBeenCalled();
    expect(idleCallbacks.size).toBe(0);
    expect(chapter.querySelector('p')?.getAttribute('style')).toBeNull();
  });

  it('processes every paragraph through the last one across multiple elapsed-time idle slices', async () => {
    const count = 120;
    chapter.innerHTML = Array.from({ length: count }, (_, index) =>
      `<p data-zr-block="${index}">段落 ${index}</p>`).join('');

    let now = 0;
    vi.spyOn(window.performance, 'now').mockImplementation(() => now);
    const baseStyle = vi.mocked(window.getComputedStyle).getMockImplementation()!;
    vi.mocked(window.getComputedStyle).mockImplementation((element) => {
      now += 1;
      return baseStyle(element);
    });
    layout.mockImplementation(() => {
      now += 1;
      return { height: 48, lineCount: 2 };
    });

    const scrollLayout = createPretextScrollLayout(chapter)!;
    scrollLayout.attach();
    await startIdleLayout();

    let slices = 0;
    while (idleCallbacks.size) {
      const [id, callback] = idleCallbacks.entries().next().value!;
      idleCallbacks.delete(id);
      const sliceStart = now;
      slices += 1;
      callback({ didTimeout: false, timeRemaining: () => Math.max(0, sliceStart + 10 - now) });
      // No styles should be committed before the final animation frame.
      expect(chapter.querySelectorAll('p[style*="contain-intrinsic-block-size"]')).toHaveLength(0);
    }

    expect(slices).toBeGreaterThan(10);
    vi.advanceTimersToNextFrame();

    const paragraphs = Array.from(chapter.querySelectorAll('p'));
    expect(chapter.querySelectorAll('p[style*="contain-intrinsic-block-size"]')).toHaveLength(count);
    expect(paragraphs[0].style.contentVisibility).toBe('auto');
    expect(paragraphs[0].style.containIntrinsicBlockSize).toBe('auto 48px');
    expect(paragraphs[count - 1].style.contentVisibility).toBe('auto');
    expect(paragraphs[count - 1].style.containIntrinsicBlockSize).toBe('auto 48px');
    expect(prepare).toHaveBeenCalledTimes(count);
    expect(prepare).toHaveBeenLastCalledWith(`段落 ${count - 1}`, 'normal 400 17px serif', {
      letterSpacing: 0, wordBreak: 'normal',
    });
    expect(layout).toHaveBeenCalledTimes(count);
  });

  it('continues measuring all paragraphs when deadline.timeRemaining() is exhausted across slices', async () => {
    const count = 96;
    chapter.innerHTML = Array.from({ length: count }, (_, index) =>
      `<p data-zr-block="${index}">段落 ${index}</p>`).join('');

    const scrollLayout = createPretextScrollLayout(chapter)!;
    scrollLayout.attach();
    await startIdleLayout();

    let slices = 0;
    while (idleCallbacks.size) {
      const [id, callback] = idleCallbacks.entries().next().value!;
      idleCallbacks.delete(id);
      slices += 1;
      let checksRemaining = 3;
      callback({
        didTimeout: false,
        timeRemaining: () => (checksRemaining-- > 0 ? 10 : 1),
      });
    }

    expect(slices).toBeGreaterThan(10);
    vi.advanceTimersToNextFrame();

    const paragraphs = Array.from(chapter.querySelectorAll('p'));
    expect(chapter.querySelectorAll('p[style*="contain-intrinsic-block-size"]')).toHaveLength(count);
    expect(paragraphs[0].style.containIntrinsicBlockSize).toBe('auto 48px');
    expect(paragraphs[count - 1].style.containIntrinsicBlockSize).toBe('auto 48px');
    expect(paragraphs[count - 1].style.contentVisibility).toBe('auto');
    expect(prepare).toHaveBeenCalledTimes(count);
  });

  it('stops cleanly with no further work or DOM mutations when cancelled mid-traversal', async () => {
    const count = 100;
    chapter.innerHTML = Array.from({ length: count }, (_, index) =>
      `<p data-zr-block="${index}">段落 ${index}</p>`).join('');

    let now = 0;
    vi.spyOn(window.performance, 'now').mockImplementation(() => now);
    const baseStyle = vi.mocked(window.getComputedStyle).getMockImplementation()!;
    vi.mocked(window.getComputedStyle).mockImplementation((element) => {
      now += 1;
      return baseStyle(element);
    });
    layout.mockImplementation(() => {
      now += 1;
      return { height: 48, lineCount: 2 };
    });

    const scrollLayout = createPretextScrollLayout(chapter)!;
    scrollLayout.attach();
    await startIdleLayout();

    // Advance into the candidate-reading phase (100 stack elements + ~20 candidates at 4/slice).
    for (let i = 0; i < 30 && idleCallbacks.size; i += 1) {
      const [id, callback] = idleCallbacks.entries().next().value!;
      idleCallbacks.delete(id);
      callback({ didTimeout: false, timeRemaining: () => 10 });
    }
    expect(idleCallbacks.size).toBe(1);

    scrollLayout.reset();
    expect(idleCallbacks.size).toBe(0);
    const prepareCallsAtCancel = prepare.mock.calls.length;
    const layoutCallsAtCancel = layout.mock.calls.length;

    vi.advanceTimersByTime(500);
    vi.advanceTimersToNextFrame();

    expect(idleCallbacks.size).toBe(0);
    expect(prepare).toHaveBeenCalledTimes(prepareCallsAtCancel);
    expect(layout).toHaveBeenCalledTimes(layoutCallsAtCancel);
    expect(chapter.querySelectorAll('p[style]')).toHaveLength(0);
  });

  it('does not mutate detached paragraphs or stale state when switching chapters mid-traversal', async () => {
    const chapter1Count = 100;
    const chapter2Count = 80;
    chapter.innerHTML = Array.from({ length: chapter1Count }, (_, index) =>
      `<p data-zr-block="${index}">第一章段落 ${index}</p>`).join('');
    const oldParagraphs = Array.from(chapter.querySelectorAll('p'));

    let now = 0;
    vi.spyOn(window.performance, 'now').mockImplementation(() => now);
    const baseStyle = vi.mocked(window.getComputedStyle).getMockImplementation()!;
    vi.mocked(window.getComputedStyle).mockImplementation((element) => {
      now += 1;
      return baseStyle(element);
    });
    layout.mockImplementation(() => {
      now += 1;
      return { height: 48, lineCount: 2 };
    });

    const scrollLayout = createPretextScrollLayout(chapter)!;
    scrollLayout.attach();
    await startIdleLayout();

    // Advance partway into Chapter 1's measurement phase (still mid-traversal).
    for (let i = 0; i < 55 && idleCallbacks.size; i += 1) {
      const [id, callback] = idleCallbacks.entries().next().value!;
      idleCallbacks.delete(id);
      callback({ didTimeout: false, timeRemaining: () => 10 });
    }
    expect(prepare.mock.calls.length).toBeGreaterThan(0);
    expect(prepare.mock.calls.length).toBeLessThan(chapter1Count);
    expect(idleCallbacks.size).toBe(1);

    // Switch chapter mid-traversal.
    scrollLayout.reset();
    prepare.mockClear();
    layout.mockClear();
    chapter.innerHTML = Array.from({ length: chapter2Count }, (_, index) =>
      `<p data-zr-block="${index}">第二章段落 ${index}</p>`).join('');
    scrollLayout.attach();
    await startIdleLayout();

    let chapter2Slices = 0;
    while (idleCallbacks.size) {
      const [id, callback] = idleCallbacks.entries().next().value!;
      idleCallbacks.delete(id);
      chapter2Slices += 1;
      callback({ didTimeout: false, timeRemaining: () => 10 });
    }
    expect(chapter2Slices).toBeGreaterThan(5);
    vi.advanceTimersToNextFrame();

    expect(oldParagraphs.every((p) => p.getAttribute('style') === null)).toBe(true);
    const newParagraphs = Array.from(chapter.querySelectorAll('p'));
    expect(chapter.querySelectorAll('p[style*="contain-intrinsic-block-size"]')).toHaveLength(chapter2Count);
    expect(newParagraphs[0].style.containIntrinsicBlockSize).toBe('auto 48px');
    expect(newParagraphs[chapter2Count - 1].style.containIntrinsicBlockSize).toBe('auto 48px');
    expect(prepare).toHaveBeenCalledTimes(chapter2Count);
    expect((prepare.mock.calls as unknown[][]).every(([text]) => String(text).startsWith('第二章段落'))).toBe(true);
    expect(prepare).toHaveBeenLastCalledWith(`第二章段落 ${chapter2Count - 1}`, 'normal 400 17px serif', {
      letterSpacing: 0, wordBreak: 'normal',
    });
  });

  it('aborts cleanly if a floated element is encountered in a later idle slice', async () => {
    const count = 80;
    chapter.innerHTML = Array.from({ length: count }, (_, index) =>
      `<p data-zr-block="${index}">段落 ${index}</p>`).join('');
    floatElement = chapter.lastElementChild;

    let now = 0;
    vi.spyOn(window.performance, 'now').mockImplementation(() => now);
    const baseStyle = vi.mocked(window.getComputedStyle).getMockImplementation()!;
    vi.mocked(window.getComputedStyle).mockImplementation((element) => {
      now += 1;
      return baseStyle(element);
    });

    const scrollLayout = createPretextScrollLayout(chapter)!;
    scrollLayout.attach();
    await startIdleLayout();

    let slices = 0;
    while (idleCallbacks.size) {
      const [id, callback] = idleCallbacks.entries().next().value!;
      idleCallbacks.delete(id);
      slices += 1;
      callback({ didTimeout: false, timeRemaining: () => 10 });
    }
    vi.advanceTimersToNextFrame();

    expect(slices).toBeGreaterThan(5);
    expect(prepare).not.toHaveBeenCalled();
    expect(chapter.querySelectorAll('p[style]')).toHaveLength(0);
  });
});
