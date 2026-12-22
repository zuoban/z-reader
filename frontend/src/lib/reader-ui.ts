import type { CSSProperties, KeyboardEvent } from "react";
import {
  PRESET_STYLES,
  type ReaderThemePreset,
  type ThemeColors,
} from "@/lib/reader-theme-presets";

/** Restrained indigo accent shared by every chrome scheme (matches the app primary). */
const CHROME_ACCENT = { light: "#4338ca", dark: "#818cf8" } as const;

function deriveChromeScheme(preset: ReaderThemePreset): ThemeColors {
  const base = PRESET_STYLES[preset];
  return {
    ...base,
    link: preset === "dark" ? CHROME_ACCENT.dark : CHROME_ACCENT.light,
  };
}

/** Chrome schemes for the app's light/dark appearance (cool-neutral). */
export const READER_CHROME_SCHEMES: Record<"light" | "dark", ThemeColors> = {
  light: deriveChromeScheme("light"),
  dark: deriveChromeScheme("dark"),
};

/**
 * Reader chrome (toolbar, panels, status bar) derives its surfaces from the reading
 * preset so it stays paper-harmonized; only the accent is the shared indigo.
 */
export const READER_CHROME_PRESETS: Record<ReaderThemePreset, ThemeColors> = {
  light: READER_CHROME_SCHEMES.light,
  sepia: deriveChromeScheme("sepia"),
  green: deriveChromeScheme("green"),
  dark: READER_CHROME_SCHEMES.dark,
};

function isDarkSurface(hex: string): boolean {
  const cleaned = hex.replace("#", "");
  if (cleaned.length !== 3 && cleaned.length !== 6) return false;
  const full =
    cleaned.length === 3
      ? cleaned
          .split("")
          .map((ch) => `${ch}${ch}`)
          .join("")
      : cleaned;
  const r = parseInt(full.slice(0, 2), 16);
  const g = parseInt(full.slice(2, 4), 16);
  const b = parseInt(full.slice(4, 6), 16);
  if ([r, g, b].some(Number.isNaN)) return false;
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 < 0.45;
}

export function withOpacity(color: string | undefined, opacity: number) {
  if (!color) return "";
  if (!color.startsWith("#")) return color;

  const normalized =
    color.length === 4
      ? `#${color[1]}${color[1]}${color[2]}${color[2]}${color[3]}${color[3]}`
      : color;

  const hexOpacity = Math.round(Math.min(Math.max(opacity, 0), 1) * 255)
    .toString(16)
    .padStart(2, "0");

  return `${normalized}${hexOpacity}`;
}

export function getModernReaderSurface(uiScheme: ThemeColors) {
  return {
    fg: uiScheme.fg,
    muted: withOpacity(uiScheme.mutedText, 0.98),
    border: uiScheme.cardBorder,
    hairline: withOpacity(uiScheme.cardBorder, 0.72),
  };
}

export function getReaderPanelThemeVars(uiScheme: ThemeColors): CSSProperties {
  const surface = getModernReaderSurface(uiScheme);
  const dark = isDarkSurface(uiScheme.cardBg);

  return {
    "--reader-panel-bg": uiScheme.cardBg,
    "--reader-panel-fg": surface.fg,
    "--reader-panel-muted": surface.muted,
    "--reader-panel-border": surface.border,
    "--reader-panel-rule": surface.hairline,
    "--reader-panel-hover": uiScheme.buttonBg,
    "--reader-panel-accent": uiScheme.link,
    "--reader-panel-danger": dark ? "#f87171" : "#b91c1c",
    "--reader-panel-warning": dark ? "#fbbf24" : "#d97706",
  } as CSSProperties;
}

/** Toolbar chrome variables, derived from the active reading preset's chrome scheme. */
export function getReaderChromeThemeVars(uiScheme: ThemeColors): CSSProperties {
  return {
    "--reader-chrome-bg": uiScheme.bg,
    "--reader-chrome-menu-bg": uiScheme.cardBg,
    "--reader-chrome-rule": uiScheme.cardBorder,
    "--reader-chrome-ink": uiScheme.fg,
    "--reader-chrome-muted": uiScheme.mutedText,
    "--reader-chrome-hover": uiScheme.buttonBg,
    "--reader-chrome-accent": uiScheme.link,
  } as CSSProperties;
}

/** Status bar / mini player variables, derived from the same chrome scheme. */
export function getReaderStatusThemeVars(uiScheme: ThemeColors): CSSProperties {
  return {
    "--reader-status-bg": uiScheme.bg,
    "--reader-status-fg": uiScheme.fg,
    "--reader-status-muted": uiScheme.mutedText,
    "--reader-status-rule": uiScheme.cardBorder,
    "--reader-status-hover": uiScheme.buttonBg,
    "--reader-status-accent": uiScheme.link,
  } as CSSProperties;
}

export interface RovingListKeyOptions {
  requireActiveItem?: boolean;
  onArrowUpFromFirst?: () => void;
  stopPropagation?: boolean;
}

export function handleRovingListKeyDown(
  event: KeyboardEvent<HTMLElement>,
  container: HTMLElement | null,
  options: RovingListKeyOptions = {},
): boolean {
  if (
    event.key !== "ArrowDown" &&
    event.key !== "ArrowUp" &&
    event.key !== "Home" &&
    event.key !== "End"
  ) {
    return false;
  }

  const items = Array.from(
    container?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [],
  );
  if (items.length === 0) return false;

  const activeIndex = items.findIndex((item) => item === document.activeElement);
  if (options.requireActiveItem && activeIndex === -1) return false;

  event.preventDefault();
  if (options.stopPropagation) {
    event.stopPropagation();
  }

  if (event.key === "Home") {
    items[0]?.focus();
    return true;
  }
  if (event.key === "End") {
    items[items.length - 1]?.focus();
    return true;
  }
  if (event.key === "ArrowUp" && activeIndex === 0 && options.onArrowUpFromFirst) {
    options.onArrowUpFromFirst();
    return true;
  }

  const delta = event.key === "ArrowDown" ? 1 : -1;
  const nextIndex =
    activeIndex === -1
      ? delta > 0
        ? 0
        : items.length - 1
      : (activeIndex + delta + items.length) % items.length;
  items[nextIndex]?.focus();
  return true;
}
