import type { CSSProperties, KeyboardEvent } from "react";
import type { ReaderThemePreset, ThemeColors } from "@/lib/reader-theme-presets";

/** Unified modern chrome schemes aligned with global :root / .dark tokens. */
export const READER_CHROME_SCHEMES: Record<"light" | "dark", ThemeColors> = {
  light: {
    bg: "#f8f9fb",
    fg: "#111827",
    link: "#4338ca",
    cardBg: "#ffffff",
    cardBorder: "#e2e5ea",
    buttonBg: "#f1f3f6",
    mutedText: "#525c6a",
  },
  dark: {
    bg: "#111317",
    fg: "#f1f3f6",
    link: "#818cf8",
    cardBg: "#191c22",
    cardBorder: "#2b303a",
    buttonBg: "#232730",
    mutedText: "#a0a8b5",
  },
};

/** Paper-harmonized reader chrome presets preserving WCAG AA contrast and restrained indigo accent. */
export const READER_CHROME_PRESETS: Record<ReaderThemePreset, ThemeColors> = {
  light: READER_CHROME_SCHEMES.light,
  sepia: {
    bg: "#f0e6d2",
    fg: "#2e2419",
    link: "#4338ca",
    cardBg: "#faf4e8",
    cardBorder: "#d9cbb0",
    buttonBg: "#e7dac0",
    mutedText: "#5e4c39",
  },
  green: {
    bg: "#e2eae0",
    fg: "#1a2820",
    link: "#4338ca",
    cardBg: "#f0f5ee",
    cardBorder: "#c5d3c1",
    buttonBg: "#d4dfd0",
    mutedText: "#3d5144",
  },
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
