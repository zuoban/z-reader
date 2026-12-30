import { useCallback, useMemo } from "react";
import {
  buildReflowStylesheet,
  READER_TABLE_FONT_SCALE,
  READER_TABLE_MARGIN_EM,
} from "@/lib/reader-stylesheet";
import {
  DEFAULT_READER_THEME,
  FONT_FAMILY_OPTIONS,
  PRESET_STYLES,
  useReaderThemeState,
  type ReaderFontFamily,
  type ReaderTheme,
  type ReaderThemePreset,
  type ThemeColors,
} from "@/hooks/useReaderThemeState";

export {
  DEFAULT_READER_THEME,
  FONT_FAMILY_OPTIONS,
  PRESET_STYLES,
  READER_TABLE_FONT_SCALE,
  READER_TABLE_MARGIN_EM,
  useReaderThemeState,
};
export type { ReaderFontFamily, ReaderTheme, ReaderThemePreset, ThemeColors };

export function useReaderTheme(options: { loadFontPack?: boolean } = {}) {
  const { theme, setTheme, uiScheme } = useReaderThemeState(options);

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

  const stylesheet = useMemo(
    () =>
      buildReflowStylesheet({
        preset: themePreset,
        fontFamily,
        lineHeight,
        pagePaddingX,
        pagePaddingY,
        paragraphSpacing,
        flow,
        chineseIndent,
        punctuationSqueeze,
      }),
    [
      themePreset,
      fontFamily,
      lineHeight,
      pagePaddingX,
      pagePaddingY,
      paragraphSpacing,
      flow,
      chineseIndent,
      punctuationSqueeze,
    ],
  );

  const getStylesheet = useCallback(() => stylesheet, [stylesheet]);

  return {
    theme,
    setTheme,
    getStylesheet,
    uiScheme,
  };
}
