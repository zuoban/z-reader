import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_READER_THEME, FONT_FAMILY_OPTIONS, useReaderTheme } from '@/hooks/useReaderTheme';
import { getReaderFontFaces } from '@/lib/reader-fonts';

describe('reader font stylesheets', () => {
  const styles: HTMLStyleElement[] = [];

  function addStyles(css: string, href?: string) {
    const style = document.createElement('style');
    style.textContent = css;
    document.head.append(style);
    styles.push(style);
    // jsdom 29 serializes font-face with ordinary style properties, dropping
    // src, unicode-range and font-display. Keep browser-valid fixture descriptors.
    const faces = css.match(/@font-face\s*\{[^}]*\}/g) ?? [];
    function restoreDescriptors(rules: CSSRuleList) {
      for (const rule of Array.from(rules)) {
        if (rule.type === CSSRule.FONT_FACE_RULE) {
          Object.defineProperty(rule, 'cssText', { value: faces.shift() });
        } else if ('cssRules' in rule) {
          restoreDescriptors((rule as CSSGroupingRule).cssRules);
        }
      }
    }
    restoreDescriptors(style.sheet!.cssRules);
    if (href) Object.defineProperty(style.sheet, 'href', { value: href });
    return style.sheet!;
  }

  beforeEach(() => localStorage.clear());
  afterEach(() => styles.splice(0).forEach((style) => style.remove()));

  it('recovers unsupported layout and font options and reads legacy boolean strings', () => {
    localStorage.setItem('z-reader-theme', JSON.stringify({
      fontFamily: 'constructor', flow: 'unsupported', animated: 'false',
      chineseIndent: 'false', punctuationSqueeze: {}, extra: 'untrusted',
    }));
    const { result } = renderHook(() => useReaderTheme());
    expect(result.current.theme).toEqual({
      ...DEFAULT_READER_THEME, animated: false, chineseIndent: false,
    });
    expect(result.current.getStylesheet()).toContain(FONT_FAMILY_OPTIONS.editorial.stack);
    act(() => result.current.setTheme({ flow: 'scrolled' }));
    expect(JSON.parse(localStorage.getItem('z-reader-theme')!)).not.toHaveProperty('extra');
  });

  it('omits bundled @font-face duplication from the Shadow DOM stylesheet', () => {
    addStyles(`
      @font-face {
        font-family: 'Noto Serif SC'; font-style: normal; font-weight: 400;
        font-display: swap; unicode-range: U+4E00-4EFF;
        src: url('../media/noto-400.woff2?v=4#face') format('woff2');
      }
      @font-face {
        font-family: 'Noto Serif SC'; font-weight: 600;
        unicode-range: U+3018-301B;
        src: url('/_next/static/media/noto-compat.woff2') format('woff2');
      }
      @font-face {
        font-family: 'Crimson Text'; font-weight: 400;
        src: url("../media/crimson.woff2") format('woff2');
      }
      @font-face {
        font-family: 'LXGW WenKai TC'; font-weight: 400; font-display: swap;
        unicode-range: U+4E00-4EFF;
        src: url('../media/wenkai-tc-400.woff2') format('woff2');
      }
      @font-face {
        font-family: 'LXGW WenKai TC'; font-weight: 700; font-display: swap;
        unicode-range: U+4E00-4EFF;
        src: url('../media/wenkai-tc-700.woff2') format('woff2');
      }
      @font-face {
        font-family: 'LXGW WenKai'; font-weight: 400;
        src: url('../media/wenkai-full.woff2') format('woff2');
      }
      @font-face {
        font-family: 'Playfair Display'; src: url('../media/playfair.woff2');
      }
      .app-only-rule { color: red; }
    `, `${origin}/_next/static/css/app.css`);

    const { result } = renderHook(() => useReaderTheme());
    const css = result.current.getStylesheet();

    expect(css).not.toContain('@font-face');
    expect(css).not.toContain('Playfair Display');
    expect(css).not.toContain('app-only-rule');
    expect(css).toContain('font-family: "Crimson Text", "Noto Serif SC"');
  });

  it('keeps Shadow DOM stylesheet free of document @font-face duplication', () => {
    addStyles(`
      @media screen {
        @font-face { font-family: 'Noto Serif SC'; src: url('./fonts/noto.woff2'); }
      }
      @font-face {
        font-family: 'Noto Serif SC'; src: url('https://fonts.example/noto.woff2');
      }
    `);
    const inaccessible = addStyles('.external { color: blue; }');
    Object.defineProperty(inaccessible, 'cssRules', {
      get() { throw new DOMException('Cross-origin stylesheet', 'SecurityError'); },
    });

    const { result } = renderHook(() => useReaderTheme());
    const css = result.current.getStylesheet();

    expect(css).not.toContain('@font-face');
    expect(css).not.toContain('fonts.example');
    expect(css).not.toContain('.external');
  });

  it('renders saved classic Chinese with its bundled font stack before system fallbacks', () => {
    localStorage.setItem('z-reader-theme', JSON.stringify({ fontFamily: 'classic' }));
    addStyles(`
      @font-face {
        font-family: 'Noto Serif SC'; font-weight: 400; unicode-range: U+4E00-9FFF;
        src: url('/_next/static/media/noto-cjk.woff2') format('woff2');
      }
      @font-face {
        font-family: 'LXGW WenKai TC'; font-weight: 400; unicode-range: U+4E00-9FFF;
        src: url('/_next/static/media/wenkai-tc-cjk.woff2') format('woff2');
      }
    `);
    const { result } = renderHook(() => useReaderTheme());
    const css = result.current.getStylesheet();

    expect(result.current.theme.fontFamily).toBe('classic');
    expect(FONT_FAMILY_OPTIONS.classic.stack.split(',')[0]).toBe('"LXGW WenKai TC"');
    expect(css).not.toContain('@font-face');
    expect(css).toContain('font-family: "LXGW WenKai TC", "Kaiti SC", KaiTi, serif !important');
  });

  it('omits bundled @font-face rules when humanist font family is active', () => {
    localStorage.setItem('z-reader-theme', JSON.stringify({ fontFamily: 'humanist' }));
    addStyles(`
      @font-face {
        font-family: 'Noto Serif SC'; font-weight: 400;
        src: url('/_next/static/media/noto-cjk.woff2') format('woff2');
      }
      @font-face {
        font-family: 'LXGW WenKai TC'; font-weight: 400;
        src: url('/_next/static/media/wenkai-tc-cjk.woff2') format('woff2');
      }
    `);
    const { result } = renderHook(() => useReaderTheme());
    const css = result.current.getStylesheet();

    expect(css).not.toContain('@font-face');
    expect(css).toContain('font-family: "Noto Sans SC"');
  });

  it('caches parsed document font faces until stylesheets change', () => {
    const sheet = addStyles(`
      @font-face {
        font-family: 'Noto Serif SC'; font-weight: 400;
        src: url('/_next/static/media/noto-cache.woff2') format('woff2');
      }
    `);
    const faceRule = sheet.cssRules[0];
    const getPropertyValueSpy = vi.spyOn(
      (faceRule as CSSFontFaceRule).style,
      'getPropertyValue',
    );

    const first = getReaderFontFaces(document, ['noto serif sc']);
    const second = getReaderFontFaces(document, ['noto serif sc']);

    expect(first).toContain('noto-cache.woff2');
    expect(second).toBe(first);
    expect(getPropertyValueSpy).toHaveBeenCalledTimes(1);

    addStyles(`
      @font-face {
        font-family: 'LXGW WenKai TC'; font-weight: 400;
        src: url('/_next/static/media/wenkai-added.woff2') format('woff2');
      }
    `);
    const classic = getReaderFontFaces(document, ['lxgw wenkai tc']);
    expect(classic).toContain('wenkai-added.woff2');
  });

  it('syncs iframe color-scheme and link focus-visible outline with the active reader preset', () => {
    localStorage.setItem('z-reader-theme', JSON.stringify({ preset: 'dark' }));
    const { result, unmount } = renderHook(() => useReaderTheme());
    const darkCss = result.current.getStylesheet();

    expect(darkCss).toContain('color-scheme: dark;');
    expect(darkCss).toContain('a:focus-visible');
    expect(darkCss).toContain('outline: 2px solid #e2e6ec;');
    unmount();

    localStorage.setItem('z-reader-theme', JSON.stringify({ preset: 'sepia' }));
    const sepiaHook = renderHook(() => useReaderTheme());
    const sepiaCss = sepiaHook.result.current.getStylesheet();

    expect(sepiaHook.result.current.uiScheme.bg).toBe('#f3ead7');
    expect(sepiaCss).toContain('background: #f3ead7 !important;');
    expect(sepiaCss).toContain('color-scheme: light;');
    expect(sepiaCss).toContain('outline: 2px solid #7a4e2a;');
    sepiaHook.unmount();

    localStorage.setItem('z-reader-theme', JSON.stringify({ preset: 'green' }));
    const greenHook = renderHook(() => useReaderTheme());
    expect(greenHook.result.current.uiScheme.bg).toBe('#e6ede1');
    greenHook.unmount();
  });

  it('preserves gap: 0 and clamps numeric zero inputs instead of clobbering to defaults', () => {
    const { result, unmount } = renderHook(() => useReaderTheme());

    act(() => {
      result.current.setTheme({ gap: 0, pagePaddingX: 0, pagePaddingY: 0 });
    });

    expect(result.current.theme.gap).toBe(0);
    expect(result.current.theme.pagePaddingX).toBe(8);
    expect(result.current.theme.pagePaddingY).toBe(8);
    unmount();

    // Reloading from localStorage must preserve gap: 0 and fall back only for non-finite values.
    localStorage.setItem(
      'z-reader-theme',
      JSON.stringify({ gap: 0, fontSize: '', pagePaddingX: null }),
    );
    const reloaded = renderHook(() => useReaderTheme());
    expect(reloaded.result.current.theme.gap).toBe(0);
    expect(reloaded.result.current.theme.fontSize).toBe(DEFAULT_READER_THEME.fontSize);
    expect(reloaded.result.current.theme.pagePaddingX).toBe(DEFAULT_READER_THEME.pagePaddingX);
    reloaded.unmount();
  });

  it('includes orphan-heading guard, footnote sizing, highlight mark, and striped tables in stylesheet', () => {
    const { result } = renderHook(() => useReaderTheme());
    const css = result.current.getStylesheet();

    expect(css).toContain('break-after: avoid;');
    expect(css).toContain('sup, sub {');
    expect(css).toContain('line-height: 0;');
    expect(css).toContain('mark {');
    expect(css).toContain('tbody tr:nth-child(even)');
  });

  it('generates themed code card, syntax token, and flow-specific pre wrapping styles', () => {
    localStorage.setItem(
      'z-reader-theme',
      JSON.stringify({ preset: 'sepia', flow: 'paginated' }),
    );
    const paginatedHook = renderHook(() => useReaderTheme());
    const paginatedCss = paginatedHook.result.current.getStylesheet();

    expect(paginatedCss).toContain('.zr-code-card {');
    expect(paginatedCss).toContain('.zr-code-card[data-zr-code-short="true"]');
    expect(paginatedCss).toContain('.zr-code-card[data-zr-code-short="false"]');
    expect(paginatedCss).toContain('background: #ebe0c9;');
    expect(paginatedCss).toContain('.zr-tok-kw { color: #9e3324; }');
    expect(paginatedCss).toContain('white-space: pre-wrap !important;');
    expect(paginatedCss).toContain('overflow-x: hidden !important;');
    paginatedHook.unmount();

    localStorage.setItem(
      'z-reader-theme',
      JSON.stringify({ preset: 'dark', flow: 'scrolled' }),
    );
    const scrolledHook = renderHook(() => useReaderTheme());
    const scrolledCss = scrolledHook.result.current.getStylesheet();

    expect(scrolledCss).toContain('background: #171a20;');
    expect(scrolledCss).toContain('.zr-tok-kw { color: #f3f5f8; }');
    expect(scrolledCss).toContain('white-space: pre !important;');
    expect(scrolledCss).toContain('overflow-x: auto !important;');
    scrolledHook.unmount();
  });

  it('keeps getStylesheet stable and never scans document @font-face rules', () => {
    const sheet = addStyles(`
      @font-face {
        font-family: 'Noto Serif SC'; font-weight: 400;
        src: url('/_next/static/media/noto-stable.woff2') format('woff2');
      }
    `);
    const getPropertyValueSpy = vi.spyOn(
      (sheet.cssRules[0] as CSSFontFaceRule).style,
      'getPropertyValue',
    );

    const { result } = renderHook(() => useReaderTheme());
    const initialFn = result.current.getStylesheet;
    const initialCss = initialFn();
    expect(getPropertyValueSpy).toHaveBeenCalledTimes(0);

    act(() => {
      result.current.setTheme({ fontSize: 24, maxInlineSize: 960, gap: 3, animated: false });
    });

    expect(result.current.theme.fontSize).toBe(24);
    expect(result.current.getStylesheet).toBe(initialFn);
    expect(result.current.getStylesheet()).toBe(initialCss);
    expect(getPropertyValueSpy).toHaveBeenCalledTimes(0);
  });

  it('skips loading font packs when loadFontPack is false', () => {
    const { result } = renderHook(() => useReaderTheme({ loadFontPack: false }));
    expect(result.current.theme.fontFamily).toBeDefined();
  });

  it('emits complete syntax tokens for all presets and respects optional typography flags', () => {
    const expectedKw: Record<string, string> = {
      light: '#1f2937',
      sepia: '#9e3324',
      green: '#9c3430',
      dark: '#f3f5f8',
    };
    for (const [preset, kwColor] of Object.entries(expectedKw)) {
      localStorage.setItem(
        'z-reader-theme',
        JSON.stringify({
          preset,
          flow: preset === 'green' ? 'scrolled' : 'paginated',
          chineseIndent: false,
          punctuationSqueeze: false,
        }),
      );
      const { result, unmount } = renderHook(() => useReaderTheme({ loadFontPack: false }));
      const css = result.current.getStylesheet();
      expect(css).toContain(`.zr-tok-kw { color: ${kwColor}; }`);
      expect(css).toContain('.zr-tok-cmt { color:');
      expect(css).toContain('font-style: italic;');
      expect(css).toContain('.zr-tok-meta { color:');
      expect(css).not.toContain('text-indent: 2em !important;');
      expect(css).not.toContain('text-spacing: trim-adjacent !important;');
      if (preset === 'green') {
        expect(css).toContain('@media (max-width: 640px)');
      } else {
        expect(css).not.toContain('@media (max-width: 640px)');
      }
      unmount();
    }
  });
});
