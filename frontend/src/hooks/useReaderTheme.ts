"use client";

import { useCallback, useEffect, useSyncExternalStore } from "react";

import {
  ensureReaderFontPack,
  getReaderFontPacksVersion,
  getServerReaderFontPacksVersion,
  subscribeReaderFontPacks,
} from "@/lib/reader-font-packs";
import { getReaderFontFaces } from "@/lib/reader-fonts";
import { clamp } from "@/lib/reader-page";
import { withOpacity } from "@/lib/reader-ui";
import {
  PRESET_STYLES,
  type ReaderThemePreset,
  type ThemeColors,
} from "@/lib/reader-theme-presets";

export { PRESET_STYLES };
export type { ReaderThemePreset, ThemeColors };
export type ReaderFontFamily = "editorial" | "classic" | "humanist";

export interface ReaderTheme {
  preset: ReaderThemePreset;
  fontFamily: ReaderFontFamily;
  fontSize: number;
  lineHeight: number;
  pagePaddingX: number;
  pagePaddingY: number;
  paragraphSpacing: number;
  flow: "paginated" | "scrolled";
  maxInlineSize: number;
  gap: number;
  animated: boolean;
  chineseIndent: boolean;
  punctuationSqueeze: boolean;
}

export const FONT_FAMILY_OPTIONS: Record<
  ReaderFontFamily,
  {
    label: string;
    description: string;
    stack: string;
  }
> = {
  editorial: {
    label: "杂志衬线",
    description: "更有书页感，适合长篇阅读",
    stack: '"Crimson Text", "Noto Serif SC", "Iowan Old Style", Georgia, serif',
  },
  classic: {
    label: "书卷楷体",
    description: "霞鹜文楷，带有手写笔意的书卷气质",
    stack: '"LXGW WenKai TC", "Kaiti SC", KaiTi, serif',
  },
  humanist: {
    label: "人文无衬线",
    description: "更现代，适合屏幕阅读",
    stack: '"Noto Sans SC", "Avenir Next", Avenir, "Helvetica Neue", Helvetica, sans-serif',
  },
};

const BUNDLED_FONT_FAMILIES: Record<ReaderFontFamily, readonly string[]> = {
  editorial: ["crimson text", "noto serif sc"],
  classic: ["lxgw wenkai tc"],
  humanist: [],
};

const CODE_FONT_STACK =
  '"JetBrains Mono", "SFMono-Regular", ui-monospace, Menlo, Monaco, Consolas, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", monospace';

interface CodeBlockPalette {
  bg: string;
  headerBg: string;
  border: string;
  inlineBg: string;
  inlineBorder: string;
  langColor: string;
  copyColor: string;
  copyHoverBg: string;
  copyHoverColor: string;
  copiedColor: string;
  tokKw: string;
  tokStr: string;
  tokCmt: string;
  tokNum: string;
  tokFn: string;
  tokType: string;
  tokProp: string;
  tokMeta: string;
}

const CODE_PALETTES: Record<ReaderThemePreset, CodeBlockPalette> = {
  light: {
    bg: "#f2f2f2",
    headerBg: "#eaeaea",
    border: "#dbdbdb",
    inlineBg: "#ededed",
    inlineBorder: "#dedede",
    langColor: "#5c5c5c",
    copyColor: "#525252",
    copyHoverBg: "rgba(0, 0, 0, 0.065)",
    copyHoverColor: PRESET_STYLES.light.fg,
    copiedColor: PRESET_STYLES.light.link,
    tokKw: "#202020",
    tokStr: "#4a4a4a",
    tokCmt: "#676767",
    tokNum: "#464646",
    tokFn: "#303030",
    tokType: "#393939",
    tokProp: "#4d4d4d",
    tokMeta: PRESET_STYLES.light.link,
  },
  sepia: {
    bg: "#ebe0c9",
    headerBg: "#e3d5b9",
    border: "#d4c09b",
    inlineBg: "#e8dcc3",
    inlineBorder: "#d5c29f",
    langColor: "#6b553f",
    copyColor: "#5c4835",
    copyHoverBg: "rgba(63, 49, 36, 0.075)",
    copyHoverColor: "#3f3124",
    copiedColor: "#2c6b3f",
    tokKw: "#9e3324",
    tokStr: "#2f6237",
    tokCmt: "#7d6a54",
    tokNum: "#23527c",
    tokFn: "#67417e",
    tokType: "#8c4a12",
    tokProp: "#1d5a68",
    tokMeta: "#7a4e2a",
  },
  green: {
    bg: "#dce6d6",
    headerBg: "#d2dfcb",
    border: "#becfba",
    inlineBg: "#d9e4d3",
    inlineBorder: "#c1d1bc",
    langColor: "#45594c",
    copyColor: "#384b3f",
    copyHoverBg: "rgba(31, 46, 37, 0.075)",
    copyHoverColor: "#1f2e25",
    copiedColor: "#20633b",
    tokKw: "#9c3430",
    tokStr: "#22613b",
    tokCmt: "#596e60",
    tokNum: "#1b5280",
    tokFn: "#5e3f87",
    tokType: "#874c15",
    tokProp: "#175969",
    tokMeta: "#3d6349",
  },
  dark: {
    bg: "#202020",
    headerBg: "#272727",
    border: "#383838",
    inlineBg: "#282828",
    inlineBorder: "#383838",
    langColor: "#b3b3b3",
    copyColor: "#bdbdbd",
    copyHoverBg: "rgba(255, 255, 255, 0.08)",
    copyHoverColor: PRESET_STYLES.dark.fg,
    copiedColor: PRESET_STYLES.dark.link,
    tokKw: "#f5f5f5",
    tokStr: "#c2c2c2",
    tokCmt: "#a3a3a3",
    tokNum: "#c8c8c8",
    tokFn: "#dedede",
    tokType: "#d8d8d8",
    tokProp: "#c4c4c4",
    tokMeta: PRESET_STYLES.dark.link,
  },
};

export const READER_TABLE_FONT_SCALE = 0.95;
export const READER_TABLE_MARGIN_EM = 1.1;

export const DEFAULT_READER_THEME: ReaderTheme = {
  preset: "light",
  fontFamily: "editorial",
  fontSize: 17,
  lineHeight: 1.7,
  pagePaddingX: 22,
  pagePaddingY: 18,
  paragraphSpacing: 1.15,
  flow: "paginated",
  maxInlineSize: 1200,
  gap: 5,
  animated: true,
  chineseIndent: true,
  punctuationSqueeze: true,
};

const STORAGE_KEY = "z-reader-theme";

let cachedTheme: ReaderTheme | null = null;
let cachedThemeRaw: string | null = null;

function normalizePreset(value: unknown): ReaderTheme["preset"] | null {
  return value === "light" || value === "sepia" || value === "green" || value === "dark"
    ? value
    : null;
}

function clampNumeric(value: unknown, fallback: number, min: number, max: number) {
  const numeric =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : Number.NaN;
  return clamp(Number.isFinite(numeric) ? numeric : fallback, min, max);
}

function normalizeReaderTheme(theme: ReaderTheme): ReaderTheme {
  return {
    ...theme,
    fontSize: clampNumeric(theme.fontSize, DEFAULT_READER_THEME.fontSize, 12, 32),
    lineHeight: clampNumeric(theme.lineHeight, DEFAULT_READER_THEME.lineHeight, 1.2, 2.2),
    pagePaddingX: clampNumeric(theme.pagePaddingX, DEFAULT_READER_THEME.pagePaddingX, 8, 56),
    pagePaddingY: clampNumeric(theme.pagePaddingY, DEFAULT_READER_THEME.pagePaddingY, 8, 48),
    paragraphSpacing: clampNumeric(
      theme.paragraphSpacing,
      DEFAULT_READER_THEME.paragraphSpacing,
      0.6,
      2.2
    ),
    maxInlineSize: clampNumeric(
      theme.maxInlineSize,
      DEFAULT_READER_THEME.maxInlineSize,
      520,
      1400
    ),
    gap: clampNumeric(theme.gap, DEFAULT_READER_THEME.gap, 0, 12),
    animated: Boolean(theme.animated),
    chineseIndent: theme.chineseIndent !== undefined ? Boolean(theme.chineseIndent) : DEFAULT_READER_THEME.chineseIndent,
    punctuationSqueeze: theme.punctuationSqueeze !== undefined ? Boolean(theme.punctuationSqueeze) : DEFAULT_READER_THEME.punctuationSqueeze,
  };
}

function subscribe(callback: () => void) {
  const handler = () => {
    cachedTheme = null;
    cachedThemeRaw = null;
    callback();
  };
  window.addEventListener("storage", handler);
  window.addEventListener("z-reader-theme-change", handler);
  return () => {
    window.removeEventListener("storage", handler);
    window.removeEventListener("z-reader-theme-change", handler);
  };
}

function getSnapshot(): ReaderTheme {
  if (typeof window === "undefined") return SERVER_SNAPSHOT;

  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (cachedTheme && cachedThemeRaw === saved) return cachedTheme;

    const baseTheme = { ...DEFAULT_READER_THEME };

    // Merge stored preset and reader-specific overrides in a single parse.
    if (saved) {
      try {
        const parsed = JSON.parse(saved);
        const preset = normalizePreset(parsed?.preset);
        if (preset) baseTheme.preset = preset;
        if (parsed?.fontFamily) baseTheme.fontFamily = parsed.fontFamily;
        if (parsed?.fontSize !== undefined) baseTheme.fontSize = parsed.fontSize;
        if (parsed?.lineHeight !== undefined) baseTheme.lineHeight = parsed.lineHeight;
        if (parsed?.pagePaddingX !== undefined) baseTheme.pagePaddingX = parsed.pagePaddingX;
        if (parsed?.pagePaddingY !== undefined) baseTheme.pagePaddingY = parsed.pagePaddingY;
        if (parsed?.paragraphSpacing !== undefined) baseTheme.paragraphSpacing = parsed.paragraphSpacing;
        if (parsed?.flow) baseTheme.flow = parsed.flow;
        if (parsed?.maxInlineSize !== undefined) baseTheme.maxInlineSize = parsed.maxInlineSize;
        if (parsed?.gap !== undefined) baseTheme.gap = parsed.gap;
        if (parsed?.animated !== undefined) baseTheme.animated = parsed.animated;
        if (parsed?.chineseIndent !== undefined) baseTheme.chineseIndent = parsed.chineseIndent;
        if (parsed?.punctuationSqueeze !== undefined) baseTheme.punctuationSqueeze = parsed.punctuationSqueeze;
      } catch {
        // ignore
      }
    }

    const normalized = normalizeReaderTheme(baseTheme);
    cachedTheme = normalized;
    cachedThemeRaw = saved;
    return normalized;
  } catch (err) {
    console.error("Failed to load theme from localStorage:", err);
  }
  cachedTheme = normalizeReaderTheme(DEFAULT_READER_THEME);
  cachedThemeRaw = null;
  return cachedTheme;
}


const SERVER_SNAPSHOT = normalizeReaderTheme(DEFAULT_READER_THEME);

function getServerSnapshot(): ReaderTheme {
  return SERVER_SNAPSHOT;
}

export function useReaderTheme() {
  const theme = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  const fontPackVersion = useSyncExternalStore(
    subscribeReaderFontPacks,
    getReaderFontPacksVersion,
    getServerReaderFontPacksVersion,
  );

  useEffect(() => {
    void ensureReaderFontPack(theme.fontFamily);
  }, [theme.fontFamily]);

  const setTheme = useCallback(
    (newTheme: Partial<ReaderTheme>) => {
      const updated = normalizeReaderTheme({ ...theme, ...newTheme });
      const raw = JSON.stringify(updated);
      localStorage.setItem(STORAGE_KEY, raw);
      cachedTheme = updated;
      cachedThemeRaw = raw;
      window.dispatchEvent(new Event("z-reader-theme-change"));
    },
    [theme],
  );

  const getStylesheet = useCallback(() => {
    const preset = PRESET_STYLES[theme.preset];
    const isDark = theme.preset === "dark";
    const fontStack = FONT_FAMILY_OPTIONS[theme.fontFamily].stack;

    const selectionBg = withOpacity(preset.link, isDark ? 0.35 : 0.2);
    const selectionColor = isDark ? "#ffffff" : "inherit";
    const codePalette = CODE_PALETTES[theme.preset];

    const indentStyle = theme.chineseIndent
      ? `
        p {
          text-indent: 2em !important;
        }
        p[align="center"], p.center, p.title, p.subtitle, blockquote p, p.author, p.epigraph, .zr-code-card p, pre p {
          text-indent: 0 !important;
        }
      `
      : "";

    const punctuationStyle = theme.punctuationSqueeze
      ? `
        html, body, p, div, span {
          text-spacing: trim-adjacent !important;
          font-variant-east-asian: proportional-width !important;
          text-justify: inter-ideograph !important;
        }
        pre, pre *, code, kbd, samp, .zr-code-header, .zr-code-header * {
          text-spacing: normal !important;
          font-variant-east-asian: normal !important;
          text-justify: auto !important;
        }
      `
      : "";

    const headingWeight = theme.fontFamily === "humanist" ? 650 : 600;
    const scrollbarThumb = withOpacity(preset.fg, isDark ? 0.22 : 0.16);
    const scrollbarThumbHover = withOpacity(preset.fg, isDark ? 0.34 : 0.26);
    const hrColor = withOpacity(preset.fg, isDark ? 0.14 : 0.12);

    const fontFaces =
      fontPackVersion < 0 || typeof document === "undefined"
        ? ""
        : getReaderFontFaces(document, BUNDLED_FONT_FAMILIES[theme.fontFamily]);

    const bodyPaddingRules =
      theme.flow === "scrolled"
        ? `
        padding-top: ${theme.pagePaddingY}px !important;
        padding-bottom: calc(${theme.pagePaddingY}px + 2.25rem) !important;
        padding-inline: ${theme.pagePaddingX}px !important;
      `
        : "";
    const mobileBodyPaddingRules =
      theme.flow === "scrolled"
        ? `
      @media (max-width: 640px) {
        body, .zr-chapter-body {
          padding-top: ${theme.pagePaddingY}px !important;
          padding-bottom: calc(${theme.pagePaddingY}px + 2.5rem) !important;
          padding-inline: ${Math.max(8, theme.pagePaddingX - 8)}px !important;
        }
      }
      `
        : "";
    const preWrapRules =
      theme.flow === "paginated"
        ? `
        white-space: pre-wrap !important;
        overflow-wrap: anywhere !important;
        word-break: break-word !important;
        overflow-x: hidden !important;
      `
        : `
        white-space: pre !important;
        overflow-wrap: normal !important;
        word-break: normal !important;
        overflow-x: auto !important;
      `;

    return `
      ${fontFaces}
      html, :host {
        color-scheme: ${isDark ? "dark" : "light"};
        background: ${preset.bg} !important;
        color: ${preset.fg} !important;
        scrollbar-width: thin;
        scrollbar-color: ${scrollbarThumb} transparent;
      }
      body, .zr-chapter-body {
        background: ${preset.bg} !important;
        color: ${preset.fg} !important;
        font-size: var(--zr-reader-font-size, ${DEFAULT_READER_THEME.fontSize}px) !important;
        line-height: ${theme.lineHeight} !important;
        ${bodyPaddingRules}
        font-family: ${fontStack} !important;
        box-sizing: border-box;
        text-rendering: optimizeLegibility;
        -webkit-font-smoothing: antialiased;
        -moz-osx-font-smoothing: grayscale;
        font-feature-settings: "kern" 1, "liga" 1, "calt" 1;
        word-break: break-word;
        overflow-wrap: anywhere;
      }
      ${mobileBodyPaddingRules}
      * {
        scrollbar-width: thin;
        scrollbar-color: ${scrollbarThumb} transparent;
      }
      *::-webkit-scrollbar {
        width: 8px;
        height: 8px;
      }
      *::-webkit-scrollbar-track {
        background: transparent;
      }
      *::-webkit-scrollbar-thumb {
        background: ${scrollbarThumb};
        border-radius: 999px;
        border: 2px solid transparent;
        background-clip: padding-box;
      }
      *::-webkit-scrollbar-thumb:hover {
        background: ${scrollbarThumbHover};
        background-clip: padding-box;
      }
      h1, h2, h3, h4, h5, h6 {
        color: ${preset.fg} !important;
        font-family: ${fontStack} !important;
        font-weight: ${headingWeight} !important;
        line-height: 1.28 !important;
        letter-spacing: -0.015em;
        margin: 1.35em 0 0.55em !important;
        text-wrap: balance;
        break-after: avoid;
        page-break-after: avoid;
      }
      h1 { font-size: 1.55em !important; }
      h2 { font-size: 1.32em !important; }
      h3 { font-size: 1.15em !important; }
      h4, h5, h6 { font-size: 1.05em !important; }
      p {
        line-height: ${theme.lineHeight} !important;
        margin: ${theme.paragraphSpacing}em 0 !important;
        text-align: justify;
        hyphens: auto;
      }
      li {
        line-height: ${theme.lineHeight} !important;
        margin: 0.35em 0 !important;
      }
      ul, ol {
        padding-inline-start: 1.4em !important;
        margin: 0.85em 0 !important;
      }
      blockquote {
        margin: 1.35em 0 !important;
        padding: 0.65em 1.15em !important;
        border-left: 3px solid ${withOpacity(preset.link, 0.55)};
        border-radius: 0 0.65rem 0.65rem 0;
        background: ${withOpacity(preset.link, isDark ? 0.08 : 0.06)};
        color: ${withOpacity(preset.fg, 0.92)} !important;
        break-inside: avoid;
        page-break-inside: avoid;
      }
      blockquote p {
        margin: 0.45em 0 !important;
      }
      hr {
        border: 0 !important;
        height: 1px !important;
        margin: 1.75em auto !important;
        max-width: 42% !important;
        background: linear-gradient(90deg, transparent, ${hrColor}, transparent) !important;
      }
      a {
        color: ${preset.link} !important;
        text-decoration: underline;
        text-decoration-thickness: 1px;
        text-underline-offset: 0.2em;
        text-decoration-color: ${withOpacity(preset.link, 0.45)};
      }
      a:hover {
        text-decoration-color: ${preset.link};
      }
      a:focus-visible {
        outline: 2px solid ${preset.link};
        outline-offset: 2px;
        border-radius: 0.2rem;
      }
      @media (prefers-reduced-motion: reduce) {
        html {
          scroll-behavior: auto;
        }
      }
      img, svg, video {
        max-width: 100% !important;
        height: auto !important;
      }
      img {
        border-radius: 0.5rem;
        box-shadow: 0 6px 20px -10px ${withOpacity(preset.fg, isDark ? 0.5 : 0.16)};
      }
      figure {
        margin: 1.4em auto !important;
        text-align: center;
        break-inside: avoid;
        page-break-inside: avoid;
      }
      figcaption {
        margin-top: 0.6em !important;
        font-size: 0.85em !important;
        line-height: 1.5 !important;
        color: ${withOpacity(preset.fg, 0.7)} !important;
      }
      sup, sub {
        font-size: 0.72em;
        line-height: 0;
        position: relative;
        vertical-align: baseline;
      }
      sup {
        top: -0.45em;
      }
      sub {
        bottom: -0.25em;
      }
      ruby rt {
        font-size: 0.6em;
        opacity: 0.78;
      }
      mark {
        background: ${withOpacity(preset.link, isDark ? 0.28 : 0.16)};
        color: inherit;
        border-radius: 0.2em;
        padding: 0.05em 0.18em;
      }
      table {
        border-collapse: collapse;
        width: 100%;
        max-width: 100%;
        box-sizing: border-box;
        margin: ${READER_TABLE_MARGIN_EM}em 0 !important;
        font-size: ${READER_TABLE_FONT_SCALE}em;
      }
      th, td {
        border: 1px solid ${withOpacity(preset.fg, isDark ? 0.16 : 0.12)};
        padding: 0.45em 0.65em;
        vertical-align: top;
      }
      th {
        background: ${withOpacity(preset.fg, isDark ? 0.08 : 0.05)};
        font-weight: 600;
      }
      tbody tr:nth-child(even) {
        background: ${withOpacity(preset.fg, isDark ? 0.035 : 0.02)};
      }
      ::selection {
        background: ${selectionBg} !important;
        color: ${selectionColor} !important;
      }
      :not(pre) > code, kbd, samp {
        background: ${codePalette.inlineBg};
        border: 1px solid ${codePalette.inlineBorder};
        padding: 0.12em 0.38em;
        border-radius: 0.32rem;
        font-size: 0.88em;
        font-family: ${CODE_FONT_STACK};
      }
      .zr-code-card {
        margin: 1.15em 0 !important;
        padding: 0 !important;
        border-radius: 0.6rem;
        border: 1px solid ${codePalette.border};
        background: ${codePalette.bg};
        box-sizing: border-box;
        max-width: 100%;
        box-decoration-break: clone;
        -webkit-box-decoration-break: clone;
      }
      .zr-code-card[data-zr-code-short="true"] {
        break-inside: avoid;
        page-break-inside: avoid;
      }
      .zr-code-card[data-zr-code-short="false"] {
        break-inside: auto;
        page-break-inside: auto;
      }
      .zr-code-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 0.5rem;
        padding: 0.38rem 0.85rem;
        background: ${codePalette.headerBg};
        border-bottom: 1px solid ${codePalette.border};
        border-top-left-radius: calc(0.6rem - 1px);
        border-top-right-radius: calc(0.6rem - 1px);
        font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans SC", sans-serif !important;
        font-size: 0.72rem !important;
        line-height: 1.2 !important;
        user-select: none;
        -webkit-user-select: none;
        break-after: avoid;
        page-break-after: avoid;
      }
      .zr-code-lang {
        font-weight: 600;
        letter-spacing: 0.06em;
        text-transform: uppercase;
        color: ${codePalette.langColor};
      }
      .zr-code-copy {
        appearance: none;
        display: inline-flex;
        align-items: center;
        gap: 0.3rem;
        padding: 0.2rem 0.48rem;
        margin: -0.15rem -0.25rem -0.15rem 0;
        border: 0;
        border-radius: 0.35rem;
        background: transparent;
        color: ${codePalette.copyColor};
        font: inherit;
        cursor: pointer;
        transition: background-color 140ms ease, color 140ms ease;
      }
      .zr-code-copy:hover {
        background: ${codePalette.copyHoverBg};
        color: ${codePalette.copyHoverColor};
      }
      .zr-code-copy:focus-visible {
        outline: 2px solid ${preset.link};
        outline-offset: 1px;
      }
      .zr-code-copy[data-copied="true"] {
        color: ${codePalette.copiedColor};
      }
      .zr-code-copy-icon {
        width: 13px !important;
        height: 13px !important;
        flex-shrink: 0;
        display: block;
      }
      pre {
        background: ${codePalette.bg} !important;
        color: ${preset.fg} !important;
        margin: 1.15em 0 !important;
        padding: 0.85rem 1rem !important;
        border: 1px solid ${codePalette.border} !important;
        border-radius: 0.6rem !important;
        font-family: ${CODE_FONT_STACK} !important;
        font-size: 0.85em !important;
        line-height: 1.62 !important;
        letter-spacing: 0 !important;
        text-align: left !important;
        text-indent: 0 !important;
        hyphens: none !important;
        tab-size: 4;
        font-variant-ligatures: none;
        max-width: 100%;
        box-sizing: border-box;
        ${preWrapRules}
      }
      .zr-code-card > pre {
        margin: 0 !important;
        border: 0 !important;
        border-radius: 0 0 calc(0.6rem - 1px) calc(0.6rem - 1px) !important;
        background: transparent !important;
      }
      pre code {
        background: transparent !important;
        border: 0 !important;
        padding: 0 !important;
        border-radius: 0 !important;
        font-size: 1em !important;
        font-family: inherit !important;
        color: inherit !important;
      }
      pre p {
        margin: 0 !important;
        text-indent: 0 !important;
        text-align: left !important;
        line-height: inherit !important;
      }
      pre b, pre strong {
        font-weight: 600;
      }
      .zr-tok-kw { color: ${codePalette.tokKw}; }
      .zr-tok-str { color: ${codePalette.tokStr}; }
      .zr-tok-cmt { color: ${codePalette.tokCmt}; font-style: italic; }
      .zr-tok-num { color: ${codePalette.tokNum}; }
      .zr-tok-fn { color: ${codePalette.tokFn}; }
      .zr-tok-type { color: ${codePalette.tokType}; }
      .zr-tok-prop { color: ${codePalette.tokProp}; }
      .zr-tok-meta { color: ${codePalette.tokMeta}; font-weight: 600; }
      ${indentStyle}
      ${punctuationStyle}
    `;
  }, [theme, fontPackVersion]);

  const getUIScheme = useCallback(() => {
    return theme.preset === "dark" ? PRESET_STYLES.dark : PRESET_STYLES.light;
  }, [theme.preset]);

  return {
    theme,
    setTheme,
    getStylesheet,
    getUIScheme,
  };
}
