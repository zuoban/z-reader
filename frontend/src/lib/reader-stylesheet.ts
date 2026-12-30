import { withOpacity } from "@/lib/reader-ui";
import {
  PRESET_STYLES,
  type ReaderThemePreset,
} from "@/lib/reader-theme-presets";
import {
  DEFAULT_READER_THEME,
  FONT_FAMILY_OPTIONS,
  type ReaderTheme,
} from "@/hooks/useReaderThemeState";

const CODE_FONT_STACK =
  '"JetBrains Mono", "SFMono-Regular", ui-monospace, Menlo, Monaco, Consolas, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", monospace';

// Order: bg|headerBg|border|inlineBg|inlineBorder|lang|copy|copyHoverBg|copied|kw|str|cmt|num|fn|type|prop
const CODE_PALETTES: Record<ReaderThemePreset, string> = {
  light:
    "#f1f3f6|#e9ecf0|#dde1e7|#eceff3|#dfe3e9|#566070|#4b5563|rgba(17,24,39,.065)|#15803d|#1f2937|#475467|#5f6978|#3b4556|#2b3444|#343e4f|#454f60",
  sepia:
    "#ebe0c9|#e3d5b9|#d4c09b|#e8dcc3|#d5c29f|#6b553f|#5c4835|rgba(63,49,36,.075)|#2c6b3f|#9e3324|#2f6237|#7d6a54|#23527c|#67417e|#8c4a12|#1d5a68",
  green:
    "#dce6d6|#d2dfcb|#becfba|#d9e4d3|#c1d1bc|#45594c|#384b3f|rgba(31,46,37,.075)|#20633b|#9c3430|#22613b|#596e60|#1b5280|#5e3f87|#874c15|#175969",
  dark:
    "#171a20|#1d2128|#2b303a|#1d2128|#2b303a|#a0a8b5|#b3bac6|rgba(255,255,255,.08)|#4ade80|#f3f5f8|#c0c7d2|#9ca4b1|#c6ccd6|#dce0e7|#d5dae2|#c2c8d2",
};

const CODE_TOKEN_CLASSES = ["kw", "str", "cmt", "num", "fn", "type", "prop"] as const;

export const READER_TABLE_FONT_SCALE = 0.95;
export const READER_TABLE_MARGIN_EM = 1.1;

export function buildReflowStylesheet(
  theme: Pick<
    ReaderTheme,
    | "preset"
    | "fontFamily"
    | "lineHeight"
    | "pagePaddingX"
    | "pagePaddingY"
    | "paragraphSpacing"
    | "flow"
    | "chineseIndent"
    | "punctuationSqueeze"
  >,
): string {
  const {
    preset: themePreset,
    fontFamily,
    lineHeight,
    pagePaddingX,
    pagePaddingY,
    paragraphSpacing,
    flow,
    chineseIndent,
    punctuationSqueeze,
  } = theme;
  const preset = PRESET_STYLES[themePreset];
  const isDark = themePreset === "dark";
  const fontStack = FONT_FAMILY_OPTIONS[fontFamily].stack;
  const [
    codeBg,
    codeHeaderBg,
    codeBorder,
    inlineBg,
    inlineBorder,
    langColor,
    copyColor,
    copyHoverBg,
    copiedColor,
    ...tokColors
  ] = CODE_PALETTES[themePreset].split("|");

  const scrollbarThumb = withOpacity(preset.fg, isDark ? 0.22 : 0.16);
  const scrollbarThumbHover = withOpacity(preset.fg, isDark ? 0.34 : 0.26);
  const hrColor = withOpacity(preset.fg, isDark ? 0.14 : 0.12);
  const isScrolled = flow === "scrolled";
  const isPaginated = flow === "paginated";

  const rules: string[] = [
    `html, :host { color-scheme: ${isDark ? "dark" : "light"}; }`,
    `html, :host, body, .zr-chapter-body { background: ${preset.bg} !important; }`,
    `html, :host, body, .zr-chapter-body, h1, h2, h3, h4, h5, h6, pre { color: ${preset.fg} !important; }`,
    `html, :host, * { scrollbar-width: thin; scrollbar-color: ${scrollbarThumb} transparent; }`,
    `body, .zr-chapter-body, h1, h2, h3, h4, h5, h6 { font-family: ${fontStack} !important; }`,
    `body, .zr-chapter-body, table, .zr-code-card, pre { box-sizing: border-box; }`,
    `.zr-table-wrap, table, .zr-code-card, pre { max-width: 100%; }`,
    `body, .zr-chapter-body { font-size: var(--zr-reader-font-size, ${DEFAULT_READER_THEME.fontSize}px) !important; line-height: ${lineHeight} !important; ${isScrolled ? `padding: ${pagePaddingY}px ${pagePaddingX}px calc(${pagePaddingY}px + 2.25rem) !important; ` : ""}letter-spacing: ${fontFamily === "humanist" ? "0" : "0.012em"}; font-kerning: normal; text-rendering: auto; -webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale; font-feature-settings: "kern" 1, "liga" 1, "calt" 1; word-break: break-word; overflow-wrap: anywhere; }`,
    ...(isScrolled
      ? [`@media (max-width: 640px) { body, .zr-chapter-body { padding: ${pagePaddingY}px ${Math.max(8, pagePaddingX - 8)}px calc(${pagePaddingY}px + 2.5rem) !important; } }`]
      : []),
    `*::-webkit-scrollbar { width: 8px; height: 8px; }`,
    `*::-webkit-scrollbar-track { background: transparent; }`,
    `*::-webkit-scrollbar-thumb { background: ${scrollbarThumb}; border-radius: 999px; border: 2px solid transparent; background-clip: padding-box; }`,
    `*::-webkit-scrollbar-thumb:hover { background: ${scrollbarThumbHover}; background-clip: padding-box; }`,
    `h1, h2, h3, h4, h5, h6 { font-weight: ${fontFamily === "humanist" ? 650 : 600} !important; line-height: 1.28 !important; letter-spacing: -0.02em; margin: 1.35em 0 0.55em !important; text-wrap: balance; }`,
    `h1, h2, h3, h4, h5, h6, .zr-code-header { break-after: avoid; page-break-after: avoid; }`,
    `h1, h2, h3, h4, h5, h6, p { orphans: 3; widows: 3; }`,
    `h1:first-child, h2:first-child, h3:first-child { margin-top: 0.15em !important; }`,
    `h1 + p, h2 + p, h3 + p { margin-top: 0.85em !important; }`,
    `h1 { font-size: 1.55em !important; }`,
    `h2 { font-size: 1.32em !important; }`,
    `h3 { font-size: 1.15em !important; }`,
    `h4, h5, h6 { font-size: 1.05em !important; }`,
    `p, li { line-height: ${lineHeight} !important; }`,
    `p { margin: ${paragraphSpacing}em 0 !important; text-align: justify; text-justify: inter-character; hanging-punctuation: allow-end; hyphens: auto; }`,
    `li { margin: 0.35em 0 !important; }`,
    `ul, ol { padding-inline-start: 1.4em !important; margin: 0.85em 0 !important; }`,
    `blockquote, figure, .zr-code-card[data-zr-code-short="true"] { break-inside: avoid; page-break-inside: avoid; }`,
    `blockquote { margin: 1.35em 0 !important; padding: 0.65em 1.15em !important; border-inline-start: 3px solid ${withOpacity(preset.link, 0.55)}; border-start-end-radius: 0.65rem; border-end-end-radius: 0.65rem; background: ${withOpacity(preset.link, isDark ? 0.08 : 0.06)}; box-shadow: 0 8px 24px -24px ${withOpacity(preset.fg, isDark ? 0.75 : 0.45)}; color: ${withOpacity(preset.fg, 0.92)} !important; }`,
    `blockquote p { margin: 0.45em 0 !important; }`,
    `hr { border: 0 !important; height: 1px !important; margin: 1.75em auto !important; max-width: 42% !important; background: linear-gradient(90deg, transparent, ${hrColor}, transparent) !important; }`,
    `a { color: ${preset.link} !important; text-decoration: underline; text-decoration-thickness: 1px; text-underline-offset: 0.2em; text-decoration-color: ${withOpacity(preset.link, 0.45)}; }`,
    `a:hover { text-decoration-color: ${preset.link}; text-decoration-thickness: 2px; }`,
    `a:focus-visible { outline: 2px solid ${preset.link}; outline-offset: 2px; border-radius: 0.2rem; }`,
    `@media (prefers-reduced-motion: reduce) { html { scroll-behavior: auto; } }`,
    `img, svg, video { max-width: 100% !important; height: auto !important; }`,
    `img { border-radius: 0.5rem; box-shadow: 0 6px 20px -10px ${withOpacity(preset.fg, isDark ? 0.5 : 0.16)}; }`,
    `figure { margin: 1.4em auto !important; text-align: center; }`,
    `figcaption { margin-top: 0.6em !important; font-size: 0.85em !important; line-height: 1.5 !important; color: ${withOpacity(preset.fg, 0.7)} !important; }`,
    `sup, sub { font-size: 0.72em; line-height: 0; position: relative; vertical-align: baseline; }`,
    `sup { top: -0.45em; }`,
    `sub { bottom: -0.25em; }`,
    `ruby rt { font-size: 0.6em; opacity: 0.78; }`,
    `mark { background: ${withOpacity(preset.link, isDark ? 0.28 : 0.16)}; color: inherit; border-radius: 0.2em; padding: 0.05em 0.18em; }`,
    `.zr-table-wrap { overflow-x: auto; }`,
    `table { border-collapse: collapse; width: 100%; margin: ${READER_TABLE_MARGIN_EM}em 0 !important; font-size: ${READER_TABLE_FONT_SCALE}em; }`,
    `th, td { border: 1px solid ${withOpacity(preset.fg, isDark ? 0.16 : 0.12)}; padding: 0.45em 0.65em; vertical-align: top; }`,
    `th { background: ${withOpacity(preset.fg, isDark ? 0.08 : 0.05)}; font-weight: 600; }`,
    `tbody tr:nth-child(even) { background: ${withOpacity(preset.fg, isDark ? 0.035 : 0.02)}; }`,
    `::selection { background: ${withOpacity(preset.link, isDark ? 0.35 : 0.2)} !important; color: ${isDark ? "#ffffff" : "inherit"} !important; }`,
    `:not(pre) > code, kbd, samp { background: ${inlineBg}; border: 1px solid ${inlineBorder}; padding: 0.12em 0.38em; border-radius: 0.32rem; font-size: 0.88em; font-family: ${CODE_FONT_STACK}; }`,
    `.zr-code-card { margin: 1.15em 0 !important; padding: 0 !important; border-radius: 0.6rem; border: 1px solid ${codeBorder}; background: ${codeBg}; box-decoration-break: clone; -webkit-box-decoration-break: clone; }`,
    `.zr-code-card[data-zr-code-short="false"] { break-inside: auto; page-break-inside: auto; }`,
    `.zr-code-header { display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; padding: 0.38rem 0.85rem; background: ${codeHeaderBg}; border-bottom: 1px solid ${codeBorder}; border-radius: calc(0.6rem - 1px) calc(0.6rem - 1px) 0 0; font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans SC", sans-serif !important; font-size: 0.72rem !important; line-height: 1.2 !important; user-select: none; -webkit-user-select: none; }`,
    `.zr-code-lang { font-weight: 600; letter-spacing: 0.06em; text-transform: uppercase; color: ${langColor}; }`,
    `.zr-code-copy { appearance: none; display: inline-flex; align-items: center; gap: 0.3rem; padding: 0.2rem 0.48rem; margin: -0.15rem -0.25rem -0.15rem 0; border: 0; border-radius: 0.35rem; background: transparent; color: ${copyColor}; font: inherit; cursor: pointer; transition: background-color 140ms ease, color 140ms ease; }`,
    `.zr-code-copy:hover { background: ${copyHoverBg}; color: ${preset.fg}; }`,
    `.zr-code-copy:focus-visible { outline: 2px solid ${preset.link}; outline-offset: 1px; }`,
    `.zr-code-copy[data-copied="true"] { color: ${copiedColor}; }`,
    `.zr-code-copy-icon { width: 13px !important; height: 13px !important; flex-shrink: 0; display: block; }`,
    `pre, pre p { text-align: left !important; text-indent: 0 !important; }`,
    `pre { background: ${codeBg} !important; margin: 1.15em 0 !important; padding: 0.85rem 1rem !important; border: 1px solid ${codeBorder} !important; border-radius: 0.6rem !important; font-family: ${CODE_FONT_STACK} !important; font-size: 0.85em !important; line-height: 1.62 !important; letter-spacing: 0 !important; hyphens: none !important; tab-size: 4; font-variant-ligatures: none; white-space: ${isPaginated ? "pre-wrap" : "pre"} !important; overflow-wrap: ${isPaginated ? "anywhere" : "normal"} !important; word-break: ${isPaginated ? "break-word" : "normal"} !important; overflow-x: ${isPaginated ? "hidden" : "auto"} !important; }`,
    `.zr-code-card > pre { margin: 0 !important; border: 0 !important; border-radius: 0 0 calc(0.6rem - 1px) calc(0.6rem - 1px) !important; background: transparent !important; }`,
    `pre code { background: transparent !important; border: 0 !important; padding: 0 !important; border-radius: 0 !important; font-size: 1em !important; font-family: inherit !important; color: inherit !important; }`,
    `pre p { margin: 0 !important; line-height: inherit !important; }`,
    `pre b, pre strong { font-weight: 600; }`,
    ...CODE_TOKEN_CLASSES.map(
      (name, idx) =>
        `.zr-tok-${name} { color: ${tokColors[idx]};${name === "cmt" ? " font-style: italic;" : ""} }`,
    ),
    `.zr-tok-meta { color: ${preset.link}; font-weight: 600; }`,
  ];

  if (chineseIndent) {
    rules.push(
      `p { text-indent: 2em !important; }`,
      `p[align="center"], p.center, p.title, p.subtitle, blockquote p, p.author, p.epigraph, .zr-code-card p, pre p { text-indent: 0 !important; }`,
    );
  }
  if (punctuationSqueeze) {
    rules.push(
      `html, body, p, div, span { text-spacing: trim-adjacent !important; font-variant-east-asian: proportional-width !important; text-justify: inter-ideograph !important; }`,
      `pre, pre *, code, kbd, samp, .zr-code-header, .zr-code-header * { text-spacing: normal !important; font-variant-east-asian: normal !important; text-justify: auto !important; }`,
    );
  }

  return rules.join("\n");
}
