import { useEffect, useMemo, useSyncExternalStore } from "react";
import {
  getDefaultThemeSettings,
  getThemeSettings,
  subscribeThemeSettings,
  updateThemeSettings,
} from "@/lib/theme-settings";
import { t } from '@/locales';
import { ensureReaderFontPack } from "@/lib/reader-font-packs";
import { clamp } from "@/lib/reader-page";
import { READER_CHROME_PRESETS } from "@/lib/reader-ui";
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
    label: t('杂志衬线'),
    description: t('更有书页感，适合长篇阅读'),
    stack: '"Crimson Text", "Noto Serif SC", "Iowan Old Style", Georgia, serif',
  },
  classic: {
    label: t('书卷楷体'),
    description: t('霞鹜文楷，带有手写笔意的书卷气质'),
    stack: '"LXGW WenKai TC", "Kaiti SC", KaiTi, serif',
  },
  humanist: {
    label: t('人文无衬线'),
    description: t('更现代，适合屏幕阅读'),
    stack: '"Noto Sans SC", "Avenir Next", Avenir, "Helvetica Neue", Helvetica, sans-serif',
  },
};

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

function clampNumeric(value: unknown, fallback: number, min: number, max: number) {
  const numeric =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : Number.NaN;
  return clamp(Number.isFinite(numeric) ? numeric : fallback, min, max);
}

function themeFlag(value: unknown, fallback: boolean) {
  if (value === "false" || value === false) return false;
  if (value === "true" || value === true) return true;
  return fallback;
}

function normalizeReaderTheme(theme: Partial<ReaderTheme>): ReaderTheme {
  return {
    preset: theme.preset ?? DEFAULT_READER_THEME.preset,
    fontFamily: theme.fontFamily === "classic" || theme.fontFamily === "humanist"
      ? theme.fontFamily : DEFAULT_READER_THEME.fontFamily,
    flow: theme.flow === "scrolled" ? "scrolled" : DEFAULT_READER_THEME.flow,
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
    animated: themeFlag(theme.animated, DEFAULT_READER_THEME.animated),
    chineseIndent: themeFlag(theme.chineseIndent, DEFAULT_READER_THEME.chineseIndent),
    punctuationSqueeze: themeFlag(theme.punctuationSqueeze, DEFAULT_READER_THEME.punctuationSqueeze),
  };
}

function setTheme(patch: Partial<ReaderTheme>) {
  updateThemeSettings((settings) => ({
    ...normalizeReaderTheme({ ...settings, ...patch }),
  }));
}

export function useReaderThemeState(options: { loadFontPack?: boolean } = {}) {
  const { loadFontPack = true } = options;
  const settings = useSyncExternalStore(
    subscribeThemeSettings,
    getThemeSettings,
    getDefaultThemeSettings,
  );
  const theme = useMemo(() => normalizeReaderTheme(settings), [settings]);

  useEffect(() => {
    if (!loadFontPack) return;
    void ensureReaderFontPack(theme.fontFamily);
  }, [loadFontPack, theme.fontFamily]);

  return {
    theme,
    setTheme,
    uiScheme: READER_CHROME_PRESETS[theme.preset],
  };
}
